/**
 * Project path normalization, glob matching, and SQLite WHERE predicate utilities.
 */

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
