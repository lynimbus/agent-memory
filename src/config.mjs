/**
 * Configuration loader for agent-memory.
 * Precedence: CLI/explicit overrides > AGENT_MEMORY_* env vars > config.json > defaults
 * (with OPENAI_* env vars as fallback when API URL/key are unset).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_LANGUAGE, normalizeLanguage } from "./i18n.mjs";
import { atomicWriteText } from "./utils.mjs";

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
    apiUrl: null, // null = inherit top-level apiUrl
    apiKey: null, // null = inherit top-level apiKey
    apiKeyFile: null, // null = inherit top-level apiKeyFile
    model: "gpt-4o-mini",
    timeoutMs: 120_000,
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
    model: "gpt-4o-mini",
    l1FallbackThreshold: 2,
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

export const CONFIG_SCHEMA = Object.freeze({
  dataDir: Object.freeze({ type: "string", nonEmpty: true }),
  configDir: Object.freeze({ type: "string", nonEmpty: true }),
  apiUrl: Object.freeze({ type: "string", nonEmpty: true }),
  apiKey: Object.freeze({ type: "string", nullable: true, nonEmpty: true, secret: true }),
  apiKeyFile: Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  language: Object.freeze({ type: "string", nonEmpty: true }),
  "dreaming.apiUrl": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "dreaming.apiKey": Object.freeze({ type: "string", nullable: true, nonEmpty: true, secret: true }),
  "dreaming.apiKeyFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "dreaming.model": Object.freeze({ type: "string", nonEmpty: true }),
  "dreaming.timeoutMs": Object.freeze({ type: "integer", min: 1 }),
  "dreaming.lookbackHours": Object.freeze({ type: "number", min: 0.01 }),
  "dreaming.maxInputChars": Object.freeze({ type: "integer", min: 1 }),
  "dreaming.maxMsgChars": Object.freeze({ type: "integer", min: 1 }),
  "dreaming.maxAssistantChars": Object.freeze({ type: "integer", min: 1 }),
  "dreaming.maxMemoryChars": Object.freeze({ type: "integer", min: 1 }),
  "dreaming.maxIndexChars": Object.freeze({ type: "integer", min: 1 }),
  "recentConversations.enabled": Object.freeze({ type: "boolean" }),
  "recentConversations.maxSessions": Object.freeze({ type: "integer", min: 0 }),
  "recentConversations.maxMsgChars": Object.freeze({ type: "integer", min: 1 }),
  "recentConversations.maxMsgsPerSession": Object.freeze({ type: "integer", min: 1 }),
  "recentConversations.maxTotalChars": Object.freeze({ type: "integer", min: 1 }),
  "recentConversations.filterNoise": Object.freeze({ type: "boolean" }),
  "explicitMemories.enabled": Object.freeze({ type: "boolean" }),
  "explicitMemories.maxTotalChars": Object.freeze({ type: "integer", min: 1 }),
  "explicitMemories.maxEntryChars": Object.freeze({ type: "integer", min: 1 }),
  "explicitMemories.recentForgottenLimit": Object.freeze({ type: "integer", min: 0 }),
  "explicitMemories.recentForgottenDays": Object.freeze({ type: "integer", min: 0 }),
  "recommender.enabled": Object.freeze({ type: "boolean" }),
  "recommender.mode": Object.freeze({ type: "enum", values: Object.freeze(["auto", "llm", "heuristic", "off"]) }),
  "recommender.language": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "recommender.apiUrl": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "recommender.apiKey": Object.freeze({ type: "string", nullable: true, nonEmpty: true, secret: true }),
  "recommender.apiKeyFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "recommender.model": Object.freeze({ type: "string", nonEmpty: true }),
  "recommender.l1FallbackThreshold": Object.freeze({ type: "integer", min: 0 }),
  "recommender.timeoutMs": Object.freeze({ type: "integer", min: 1 }),
  "recommender.maxCandidates": Object.freeze({ type: "integer", min: 1 }),
  "recommender.maxSelected": Object.freeze({ type: "integer", min: 1 }),
  "recommender.minScore": Object.freeze({ type: "number", min: 0, max: 1 }),
  "recommender.snippetChars": Object.freeze({ type: "integer", min: 1 }),
  "privacy.stripPrivateTags": Object.freeze({ type: "boolean" }),
  "privacy.excludedProjects": Object.freeze({ type: "stringArray" }),
  "backup.dir": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "backup.keep": Object.freeze({ type: "integer", nullable: true, min: 1 }),
  "sources.alma.enable": Object.freeze({ type: "boolean" }),
  "sources.alma.dbPath": Object.freeze({ type: "string", nonEmpty: true }),
  "sources.obelisk.enable": Object.freeze({ type: "boolean" }),
  "sources.obelisk.dbPath": Object.freeze({ type: "string", nonEmpty: true }),
  "sources.antigravity.enable": Object.freeze({ type: "boolean" }),
  "sources.antigravity.brainDir": Object.freeze({ type: "string", nonEmpty: true }),
  "sources.claude.enable": Object.freeze({ type: "boolean" }),
  "sources.claude.projectsDir": Object.freeze({ type: "string", nonEmpty: true }),
  "sources.codex.enable": Object.freeze({ type: "boolean" }),
  "sources.codex.sessionsDir": Object.freeze({ type: "string", nonEmpty: true }),
  "sources.cursor.enable": Object.freeze({ type: "boolean" }),
  "sources.cursor.storageDir": Object.freeze({ type: "string", nonEmpty: true }),
  "targets.alma.enable": Object.freeze({ type: "targetEnable" }),
  "targets.alma.dir": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.alma.memoryFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.alma.mcpServerName": Object.freeze({ type: "string", nonEmpty: true }),
  "targets.alma.apiUrl": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.alma.autoRetrieve": Object.freeze({ type: "boolean" }),
  "targets.alma.maxRetrievedMemories": Object.freeze({ type: "integer", min: 1 }),
  "targets.alma.profile": Object.freeze({ type: "enum", values: Object.freeze(["full", "compact"]) }),
  "targets.alma.maxBytes": Object.freeze({ type: "integer", nullable: true, min: 1 }),
  "targets.pi.enable": Object.freeze({ type: "targetEnable" }),
  "targets.pi.dir": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.pi.agentsFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.pi.profile": Object.freeze({ type: "enum", values: Object.freeze(["full", "compact"]) }),
  "targets.pi.maxBytes": Object.freeze({ type: "integer", nullable: true, min: 1 }),
  "targets.antigravity.enable": Object.freeze({ type: "targetEnable" }),
  "targets.antigravity.geminiFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.antigravity.mcpConfigPath": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.antigravity.mcpServerName": Object.freeze({ type: "string", nonEmpty: true }),
  "targets.antigravity.profile": Object.freeze({ type: "enum", values: Object.freeze(["full", "compact"]) }),
  "targets.antigravity.maxBytes": Object.freeze({ type: "integer", nullable: true, min: 1 }),
  "targets.claude.enable": Object.freeze({ type: "targetEnable" }),
  "targets.claude.dir": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.claude.claudeFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.claude.mcpConfigPath": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.claude.mcpServerName": Object.freeze({ type: "string", nonEmpty: true }),
  "targets.claude.injectPrompt": Object.freeze({ type: "boolean" }),
  "targets.claude.profile": Object.freeze({ type: "enum", values: Object.freeze(["full", "compact"]) }),
  "targets.claude.maxBytes": Object.freeze({ type: "integer", nullable: true, min: 1 }),
  "targets.codex.enable": Object.freeze({ type: "targetEnable" }),
  "targets.codex.dir": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.codex.agentsFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.codex.configPath": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.codex.mcpServerName": Object.freeze({ type: "string", nonEmpty: true }),
  "targets.codex.injectPrompt": Object.freeze({ type: "boolean" }),
  "targets.codex.profile": Object.freeze({ type: "enum", values: Object.freeze(["full", "compact"]) }),
  "targets.codex.maxBytes": Object.freeze({ type: "integer", nullable: true, min: 1 }),
  "targets.cursor.enable": Object.freeze({ type: "targetEnable" }),
  "targets.cursor.dir": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.cursor.rulesFile": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.cursor.mcpConfigPath": Object.freeze({ type: "string", nullable: true, nonEmpty: true }),
  "targets.cursor.mcpServerName": Object.freeze({ type: "string", nonEmpty: true }),
  "targets.cursor.injectPrompt": Object.freeze({ type: "boolean" }),
  "targets.cursor.profile": Object.freeze({ type: "enum", values: Object.freeze(["full", "compact"]) }),
  "targets.cursor.maxBytes": Object.freeze({ type: "integer", nullable: true, min: 1 }),
});

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export function isSecretConfigKey(key) {
  return Boolean(key && Object.hasOwn(CONFIG_SCHEMA, key) && CONFIG_SCHEMA[key].secret === true);
}

export function resolveConfigPath({ configPath = null } = {}) {
  const defaultConfigDir = getDefaultConfigDir();
  const explicitOverrideConfigPath = typeof configPath === "string" ? configPath.trim() : "";
  const envConfigPath =
    typeof process.env.AGENT_MEMORY_CONFIG === "string" ? process.env.AGENT_MEMORY_CONFIG.trim() : "";
  return expandHome(
    explicitOverrideConfigPath || envConfigPath || path.join(defaultConfigDir, "config.json"),
  );
}

function getNestedValue(obj, keyPath) {
  let cur = obj;
  for (const seg of keyPath.split(".")) {
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function setNestedValue(obj, keyPath, value) {
  const segs = keyPath.split(".");
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i];
    if (!cur[seg] || typeof cur[seg] !== "object" || Array.isArray(cur[seg])) {
      cur[seg] = {};
    }
    cur = cur[seg];
  }
  cur[segs[segs.length - 1]] = value;
}

function deleteNestedValue(obj, keyPath, { pruneEmptyParents = true } = {}) {
  const segs = keyPath.split(".");
  const parents = [];
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i];
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return false;
    parents.push({ parent: cur, key: seg });
    cur = cur[seg];
  }
  const leaf = segs[segs.length - 1];
  if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, leaf)) return false;
  delete cur[leaf];
  if (pruneEmptyParents) {
    for (let i = parents.length - 1; i >= 0; i -= 1) {
      const { parent, key } = parents[i];
      const child = parent[key];
      if (child && typeof child === "object" && !Array.isArray(child) && Object.keys(child).length === 0) {
        delete parent[key];
      } else {
        break;
      }
    }
  }
  return true;
}

function getToggleSiblingKey(keyPath) {
  if (keyPath.endsWith(".enable")) {
    return `${keyPath.slice(0, -".enable".length)}.enabled`;
  }
  if (keyPath.endsWith(".enabled")) {
    return `${keyPath.slice(0, -".enabled".length)}.enable`;
  }
  return null;
}

function resolveCanonicalSchemaKey(keyPath) {
  if (Object.hasOwn(CONFIG_SCHEMA, keyPath)) return keyPath;
  const sibling = getToggleSiblingKey(keyPath);
  if (sibling && Object.hasOwn(CONFIG_SCHEMA, sibling)) return sibling;
  return null;
}

function describeExpectedType(spec) {
  const nullSuffix = spec.nullable ? " or null" : "";
  switch (spec.type) {
    case "boolean":
      return `boolean (true/false)${nullSuffix}`;
    case "targetEnable":
      return `boolean (true/false) or "auto"`;
    case "enum":
      return `one of ${spec.values.map((v) => `"${v}"`).join(", ")}`;
    case "integer": {
      const bounds = [];
      if (spec.min !== undefined) bounds.push(`>= ${spec.min}`);
      if (spec.max !== undefined) bounds.push(`<= ${spec.max}`);
      const boundStr = bounds.length > 0 ? ` (${bounds.join(", ")})` : "";
      return `integer${boundStr}${nullSuffix}`;
    }
    case "number": {
      const bounds = [];
      if (spec.min !== undefined) bounds.push(`>= ${spec.min}`);
      if (spec.max !== undefined) bounds.push(`<= ${spec.max}`);
      const boundStr = bounds.length > 0 ? ` (${bounds.join(", ")})` : "";
      return `number${boundStr}${nullSuffix}`;
    }
    case "stringArray":
      return "array of strings (or comma-separated string)";
    case "string":
    default:
      return `${spec.nonEmpty ? "non-empty string" : "string"}${nullSuffix}`;
  }
}

export function validateConfigKeyValue(key, rawValue, { coerce = false } = {}) {
  if (typeof key !== "string" || !key.trim()) {
    return { valid: false, key: String(key ?? ""), error: "Config key must be a non-empty string" };
  }
  const normalizedKey = key.trim();
  const segments = normalizedKey.split(".");
  if (segments.some((s) => !s || UNSAFE_PATH_SEGMENTS.has(s))) {
    return { valid: false, key: normalizedKey, error: `Invalid config key "${normalizedKey}"` };
  }
  if (!Object.hasOwn(CONFIG_SCHEMA, normalizedKey)) {
    const existingSection = getNestedValue(DEFAULT_CONFIG, normalizedKey);
    if (existingSection && typeof existingSection === "object" && !Array.isArray(existingSection)) {
      return {
        valid: false,
        key: normalizedKey,
        error: `Config key "${normalizedKey}" is a section object; specify a leaf key (e.g. "${normalizedKey}.${Object.keys(existingSection)[0]}")`,
      };
    }
    return { valid: false, key: normalizedKey, error: `Unknown config key "${normalizedKey}"` };
  }

  const spec = CONFIG_SCHEMA[normalizedKey];
  let value = rawValue;

  if (coerce && typeof value === "string") {
    const trimmed = value.trim();
    const lower = trimmed.toLowerCase();
    if (spec.nullable && (lower === "null" || (spec.type === "string" && trimmed === ""))) {
      return { valid: true, key: normalizedKey, value: null, spec };
    }
    if (spec.type === "boolean") {
      if (lower === "true" || lower === "1" || lower === "yes") value = true;
      else if (lower === "false" || lower === "0" || lower === "no") value = false;
    } else if (spec.type === "targetEnable") {
      if (lower === "true") value = true;
      else if (lower === "false") value = false;
      else if (lower === "auto") value = "auto";
    } else if (spec.type === "integer" || spec.type === "number") {
      if (trimmed !== "") {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) value = parsed;
      }
    } else if (spec.type === "enum") {
      value = lower;
    } else if (spec.type === "stringArray") {
      if (trimmed === "") {
        value = [];
      } else if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
            value = normalizeExcludedProjects(parsed);
          }
        } catch {
          // Leave as string so validation rejects malformed JSON array cleanly
        }
      } else {
        value = normalizeExcludedProjects(trimmed);
      }
    } else if (spec.type === "string") {
      value = trimmed;
    }
  }

  if (value === null) {
    if (spec.nullable) {
      return { valid: true, key: normalizedKey, value: null, spec };
    }
    return {
      valid: false,
      key: normalizedKey,
      error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}, got null`,
    };
  }

  switch (spec.type) {
    case "boolean":
      if (typeof value !== "boolean") {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}`,
        };
      }
      return { valid: true, key: normalizedKey, value, spec };

    case "targetEnable":
      if (typeof value !== "boolean" && value !== "auto") {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}`,
        };
      }
      return { valid: true, key: normalizedKey, value, spec };

    case "enum":
      if (typeof value !== "string" || !spec.values.includes(value)) {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}`,
        };
      }
      return { valid: true, key: normalizedKey, value, spec };

    case "integer":
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}`,
        };
      }
      if (spec.type === "integer" && !Number.isInteger(value)) {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}`,
        };
      }
      if (spec.min !== undefined && value < spec.min) {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}, got ${value}`,
        };
      }
      if (spec.max !== undefined && value > spec.max) {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}, got ${value}`,
        };
      }
      return { valid: true, key: normalizedKey, value, spec };

    case "stringArray":
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}`,
        };
      }
      return {
        valid: true,
        key: normalizedKey,
        value: normalizedKey === "privacy.excludedProjects" ? normalizeExcludedProjects(value) : value,
        spec,
      };

    case "string":
    default:
      if (typeof value !== "string" || (spec.nonEmpty && !value.trim())) {
        return {
          valid: false,
          key: normalizedKey,
          error: `Invalid value for "${normalizedKey}": expected ${describeExpectedType(spec)}`,
        };
      }
      return { valid: true, key: normalizedKey, value, spec };
  }
}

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

function sanitizeAndValidateFileConfig(obj, prefix, warnings, configPath) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const sanitized = {};
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    const canonicalKey = resolveCanonicalSchemaKey(fullKey);
    if (canonicalKey) {
      const check = validateConfigKeyValue(canonicalKey, v, { coerce: false });
      if (!check.valid) {
        warnings.push({
          code: "invalid_config_value",
          path: fullKey,
          message: `Invalid config value for "${fullKey}" in ${configPath}: ${check.error}`,
        });
        continue;
      }
      sanitized[k] = v;
      continue;
    }
    const defaultVal = getNestedValue(DEFAULT_CONFIG, fullKey);
    if (defaultVal && typeof defaultVal === "object" && !Array.isArray(defaultVal)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        warnings.push({
          code: "invalid_config_value",
          path: fullKey,
          message: `Invalid config value for "${fullKey}" in ${configPath}: expected an object`,
        });
        continue;
      }
      sanitized[k] = sanitizeAndValidateFileConfig(v, fullKey, warnings, configPath);
      continue;
    }
    // Preserve unknown keys for backward compatibility (already warned by collectUnknownConfigKeys)
    sanitized[k] = v;
  }
  return sanitized;
}

function recordLeafSources(obj, sourceEntry, keySources, prefix = "") {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const fullKey = prefix ? `${prefix}.${k}` : k;
    const canonicalKey = resolveCanonicalSchemaKey(fullKey);
    if (canonicalKey) {
      keySources[canonicalKey] = sourceEntry;
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      recordLeafSources(v, sourceEntry, keySources, fullKey);
    }
  }
}

function sourceEntryFromApiKeySource(apiKeySource) {
  if (!apiKeySource) return { source: "default" };
  if (apiKeySource.startsWith("override")) return { source: "override" };
  if (apiKeySource.startsWith("env:")) {
    return { source: "env", envVar: apiKeySource.slice("env:".length) };
  }
  if (apiKeySource.startsWith("config:")) return { source: "file" };
  return { source: "default" };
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

export function loadConfig(overrides = {}) {
  const { strictConfig = false, ...restOverrides } = overrides || {};

  const defaultConfigDir = getDefaultConfigDir();
  const defaultDataDir = getDefaultDataDir();

  const explicitOverrideConfigPath =
    typeof restOverrides.configPath === "string" ? restOverrides.configPath.trim() : "";
  const envConfigPath =
    typeof process.env.AGENT_MEMORY_CONFIG === "string" ? process.env.AGENT_MEMORY_CONFIG.trim() : "";

  const configPath = resolveConfigPath({ configPath: explicitOverrideConfigPath || null });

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
    configLoaded = true;
    collectUnknownConfigKeys(parsed, DEFAULT_CONFIG, "", configWarnings, configPath);
    fileCfg = sanitizeAndValidateFileConfig(parsed, "", configWarnings, configPath);
  } else if (requireConfigFile) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  const keySources = Object.fromEntries(
    Object.keys(CONFIG_SCHEMA).map((k) => [k, { source: "default" }]),
  );

  const baseDefaults = {
    ...DEFAULT_CONFIG,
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
  recordLeafSources(fileCfg, { source: "file" }, keySources);

  const envOverrides = {};
  if (process.env.AGENT_MEMORY_DATA_DIR) {
    envOverrides.dataDir = process.env.AGENT_MEMORY_DATA_DIR;
    keySources.dataDir = { source: "env", envVar: "AGENT_MEMORY_DATA_DIR" };
  }
  const envLanguage = hasExplicitLanguage(process.env.AGENT_MEMORY_LANGUAGE)
    ? process.env.AGENT_MEMORY_LANGUAGE.trim()
    : null;
  if (envLanguage) {
    envOverrides.language = envLanguage;
    keySources.language = { source: "env", envVar: "AGENT_MEMORY_LANGUAGE" };
  }
  if (process.env.AGENT_MEMORY_API_URL) {
    envOverrides.apiUrl = process.env.AGENT_MEMORY_API_URL;
    keySources.apiUrl = { source: "env", envVar: "AGENT_MEMORY_API_URL" };
  } else if (!fileCfg.apiUrl && process.env.OPENAI_BASE_URL) {
    envOverrides.apiUrl = `${process.env.OPENAI_BASE_URL.replace(/\/+$/, "")}/chat/completions`;
    keySources.apiUrl = { source: "env", envVar: "OPENAI_BASE_URL" };
  }
  if (process.env.AGENT_MEMORY_DREAM_MODEL) {
    envOverrides.dreaming = { model: process.env.AGENT_MEMORY_DREAM_MODEL };
    keySources["dreaming.model"] = { source: "env", envVar: "AGENT_MEMORY_DREAM_MODEL" };
  }
  if (process.env.AGENT_MEMORY_REC_MODEL) {
    envOverrides.recommender = { ...envOverrides.recommender, model: process.env.AGENT_MEMORY_REC_MODEL };
    keySources["recommender.model"] = { source: "env", envVar: "AGENT_MEMORY_REC_MODEL" };
  }
  if (process.env.AGENT_MEMORY_EXCLUDED_PROJECTS !== undefined && process.env.AGENT_MEMORY_EXCLUDED_PROJECTS.trim()) {
    envOverrides.privacy = {
      excludedProjects: normalizeExcludedProjects(process.env.AGENT_MEMORY_EXCLUDED_PROJECTS),
    };
    keySources["privacy.excludedProjects"] = { source: "env", envVar: "AGENT_MEMORY_EXCLUDED_PROJECTS" };
  }

  cfg = deepMerge(cfg, envOverrides);
  cfg = deepMerge(cfg, restOverrides);
  recordLeafSources(restOverrides, { source: "override" }, keySources);

  const rawApiKeyFile =
    restOverrides.apiKeyFile ||
    process.env.AGENT_MEMORY_API_KEY_FILE ||
    fileCfg.apiKeyFile ||
    null;
  const apiKeyFile = rawApiKeyFile ? expandHome(rawApiKeyFile) : null;
  cfg.apiKeyFile = apiKeyFile;
  if (restOverrides.apiKeyFile) {
    keySources.apiKeyFile = { source: "override" };
  } else if (process.env.AGENT_MEMORY_API_KEY_FILE) {
    keySources.apiKeyFile = { source: "env", envVar: "AGENT_MEMORY_API_KEY_FILE" };
  } else if (Object.hasOwn(fileCfg, "apiKeyFile")) {
    keySources.apiKeyFile = { source: "file" };
  }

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
    } else if (process.env.OPENAI_API_KEY) {
      cfg.apiKey = process.env.OPENAI_API_KEY;
      apiKeySource = "env:OPENAI_API_KEY";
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
    } else if (process.env.OPENAI_API_KEY) {
      cfg.apiKey = process.env.OPENAI_API_KEY;
      apiKeySource = "env:OPENAI_API_KEY";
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
    } else if (process.env.OPENAI_API_KEY) {
      cfg.apiKey = process.env.OPENAI_API_KEY;
      apiKeySource = "env:OPENAI_API_KEY";
    } else {
      cfg.apiKey = null;
      apiKeySource = null;
    }
  }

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
  if (hasExplicitLanguage(restOverrides.recommender?.language)) {
    keySources["recommender.language"] = { source: "override" };
  } else if (hasExplicitLanguage(restOverrides.language)) {
    keySources["recommender.language"] = { source: "override" };
  } else if (envLanguage) {
    keySources["recommender.language"] = { source: "env", envVar: "AGENT_MEMORY_LANGUAGE" };
  } else if (hasExplicitLanguage(fileCfg.recommender?.language)) {
    keySources["recommender.language"] = { source: "file" };
  } else {
    keySources["recommender.language"] = keySources.language;
  }

  keySources.apiKey = sourceEntryFromApiKeySource(apiKeySource);
  keySources["dreaming.apiKey"] = sourceEntryFromApiKeySource(dreamingAuth.apiKeySource);
  keySources["recommender.apiKey"] = sourceEntryFromApiKeySource(recommenderAuth.apiKeySource);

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
    language: resolvedLanguage,
    configPath,
    configLoaded,
    configWarnings,
    keySources,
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
    },
    recommender: {
      ...cfg.recommender,
      language: resolvedRecommenderLanguage,
      apiUrl: recommenderApiUrl,
      apiKeyFile: recommenderAuth.apiKeyFile,
      apiKey: recommenderAuth.apiKey,
      apiKeySource: recommenderAuth.apiKeySource,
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

function readExistingConfigObject(targetPath) {
  if (!fs.existsSync(targetPath)) {
    return { exists: false, data: {} };
  }
  let raw;
  try {
    raw = fs.readFileSync(targetPath, "utf8");
  } catch (err) {
    throw new Error(`Failed to read config file ${targetPath}: ${err?.message || err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in config file ${targetPath}: ${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid config file ${targetPath}: expected a JSON object`);
  }
  return { exists: true, data: parsed };
}

function formatKeySourceEntry(entry) {
  if (!entry || typeof entry !== "object") return { source: "default" };
  return entry.envVar ? { source: entry.source || "default", envVar: entry.envVar } : { source: entry.source || "default" };
}

export function getConfigValue(cfg, key) {
  const normalizedKey = typeof key === "string" ? key.trim() : "";
  if (!normalizedKey || !Object.hasOwn(CONFIG_SCHEMA, normalizedKey)) {
    const check = validateConfigKeyValue(normalizedKey, null, { coerce: false });
    throw new Error(check.error || `Unknown config key "${normalizedKey}"`);
  }
  const rawValue = getNestedValue(cfg, normalizedKey);
  const sourceEntry = formatKeySourceEntry(cfg?.keySources?.[normalizedKey]);
  const isSecret = isSecretConfigKey(normalizedKey);
  return {
    action: "get",
    key: normalizedKey,
    value: isSecret ? null : rawValue,
    ...(isSecret ? { redacted: true, configured: Boolean(rawValue) } : {}),
    source: sourceEntry.source,
    ...(sourceEntry.envVar ? { envVar: sourceEntry.envVar } : {}),
    configPath: cfg?.configPath ?? resolveConfigPath(),
  };
}

export function setConfigValue(key, rawValue, { configPath = null, coerce = true } = {}) {
  const check = validateConfigKeyValue(key, rawValue, { coerce });
  if (!check.valid) {
    throw new Error(check.error);
  }
  const targetPath = resolveConfigPath({ configPath });
  const { exists, data } = readExistingConfigObject(targetPath);

  const nextData = structuredClone(data);
  const siblingKey = getToggleSiblingKey(check.key);
  if (siblingKey) {
    deleteNestedValue(nextData, siblingKey, { pruneEmptyParents: false });
  }
  setNestedValue(nextData, check.key, check.value);

  atomicWriteText(targetPath, `${JSON.stringify(nextData, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  });

  const effectiveCfg = loadConfig({ configPath: targetPath });
  const effectiveRaw = getNestedValue(effectiveCfg, check.key);
  const effectiveSource = formatKeySourceEntry(effectiveCfg.keySources?.[check.key]);
  const isSecret = isSecretConfigKey(check.key);
  const warnings = [];
  if (effectiveSource.source === "env" && effectiveSource.envVar) {
    warnings.push({
      code: "env_override_active",
      path: check.key,
      envVar: effectiveSource.envVar,
      message: `Environment variable ${effectiveSource.envVar} overrides "${check.key}" in ${targetPath}`,
    });
  }

  return {
    action: "set",
    key: check.key,
    value: isSecret ? null : check.value,
    effectiveValue: isSecret ? null : effectiveRaw,
    ...(isSecret ? { redacted: true, configured: Boolean(effectiveRaw) } : {}),
    source: effectiveSource.source,
    ...(effectiveSource.envVar ? { envVar: effectiveSource.envVar } : {}),
    configPath: targetPath,
    created: !exists,
    warnings,
  };
}

export function unsetConfigValue(key, { configPath = null } = {}) {
  const normalizedKey = typeof key === "string" ? key.trim() : "";
  if (!normalizedKey || !Object.hasOwn(CONFIG_SCHEMA, normalizedKey)) {
    const check = validateConfigKeyValue(normalizedKey, null, { coerce: false });
    throw new Error(check.error || `Unknown config key "${normalizedKey}"`);
  }
  const targetPath = resolveConfigPath({ configPath });
  const { exists, data } = readExistingConfigObject(targetPath);

  let removed = false;
  if (exists) {
    const nextData = structuredClone(data);
    const removedMain = deleteNestedValue(nextData, normalizedKey, { pruneEmptyParents: true });
    const siblingKey = getToggleSiblingKey(normalizedKey);
    const removedSibling = siblingKey
      ? deleteNestedValue(nextData, siblingKey, { pruneEmptyParents: true })
      : false;
    removed = removedMain || removedSibling;
    if (removed) {
      atomicWriteText(targetPath, `${JSON.stringify(nextData, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      });
    }
  }

  const effectiveCfg = loadConfig({ configPath: targetPath });
  const effectiveRaw = getNestedValue(effectiveCfg, normalizedKey);
  const effectiveSource = formatKeySourceEntry(effectiveCfg.keySources?.[normalizedKey]);
  const isSecret = isSecretConfigKey(normalizedKey);
  const warnings = [];
  if (effectiveSource.source === "env" && effectiveSource.envVar) {
    warnings.push({
      code: "env_override_active",
      path: normalizedKey,
      envVar: effectiveSource.envVar,
      message: `Environment variable ${effectiveSource.envVar} is still overriding "${normalizedKey}"`,
    });
  }

  return {
    action: "unset",
    key: normalizedKey,
    removed,
    effectiveValue: isSecret ? null : effectiveRaw,
    ...(isSecret ? { redacted: true, configured: Boolean(effectiveRaw) } : {}),
    source: effectiveSource.source,
    ...(effectiveSource.envVar ? { envVar: effectiveSource.envVar } : {}),
    configPath: targetPath,
    warnings,
  };
}
