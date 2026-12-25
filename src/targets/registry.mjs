/**
 * Declarative registry for all supported target integrations.
 * Centralizes target path topology, default MCP server names, directory
 * detection, base directory resolution, and marker eligibility.
 */

import fs from "node:fs";
import path from "node:path";

import { getTargetMode, isEnabled } from "../config.mjs";

export const DEFAULT_MCP_SERVER_NAME = "agent-memory";

function resolveAntigravityBaseDir(targetCfg) {
  if (targetCfg.geminiFile) return path.dirname(targetCfg.geminiFile);
  if (targetCfg.mcpConfigPath) {
    const parent = path.dirname(targetCfg.mcpConfigPath);
    return path.basename(parent) === "config" ? path.dirname(parent) : parent;
  }
  return null;
}

export const TARGET_REGISTRY = Object.freeze([
  Object.freeze({
    name: "alma",
    label: "Alma",
    mcpFormat: "json",
    mcpServerNameDefault: DEFAULT_MCP_SERVER_NAME,
    mcpInstallResultKey: "almaMcp",
    doctorMcpRemediation: "agent-memory install-targets",
    supportsInjectPromptGate: false,
    hasAlmaSettings: true,
    getMcpPath: (targetCfg) => (targetCfg?.dir ? path.join(targetCfg.dir, "mcp.json") : null),
    getExtensionPath: () => null,
    getMarkerPath: (targetCfg) => targetCfg?.memoryFile ?? null,
    getDetectDirs: (targetCfg) => [targetCfg?.dir],
    getFallbackBaseDir: (targetCfg) => (targetCfg?.memoryFile ? path.dirname(targetCfg.memoryFile) : null),
    getDisplayLocation: (targetCfg) => targetCfg?.memoryFile ?? targetCfg?.dir ?? "unset",
  }),
  Object.freeze({
    name: "pi",
    label: "Pi",
    mcpFormat: null,
    mcpServerNameDefault: null,
    mcpInstallResultKey: null,
    extensionInstallResultKey: "piExtension",
    doctorMcpRemediation: null,
    supportsInjectPromptGate: false,
    getMcpPath: () => null,
    getExtensionPath: (targetCfg) =>
      targetCfg?.dir ? path.join(targetCfg.dir, "extensions", "agent-memory.ts") : null,
    getMarkerPath: (targetCfg) => targetCfg?.agentsFile ?? null,
    getDetectDirs: (targetCfg) => [targetCfg?.dir],
    getFallbackBaseDir: (targetCfg) => (targetCfg?.agentsFile ? path.dirname(targetCfg.agentsFile) : null),
    getDisplayLocation: (targetCfg) => targetCfg?.agentsFile ?? targetCfg?.dir ?? "unset",
  }),
  Object.freeze({
    name: "antigravity",
    label: "Antigravity",
    mcpFormat: "json",
    mcpServerNameDefault: DEFAULT_MCP_SERVER_NAME,
    mcpInstallResultKey: "antigravityMcp",
    doctorMcpRemediation: "agent-memory install-targets",
    supportsInjectPromptGate: false,
    getMcpPath: (targetCfg) => targetCfg?.mcpConfigPath ?? null,
    getExtensionPath: () => null,
    getMarkerPath: (targetCfg) => targetCfg?.geminiFile ?? null,
    getDetectDirs: (targetCfg) => [
      targetCfg?.mcpConfigPath ? path.dirname(targetCfg.mcpConfigPath) : null,
      targetCfg?.geminiFile ? path.dirname(targetCfg.geminiFile) : null,
    ],
    getFallbackBaseDir: resolveAntigravityBaseDir,
    getDisplayLocation: (targetCfg) =>
      targetCfg?.geminiFile ?? targetCfg?.mcpConfigPath ?? targetCfg?.dir ?? "unset",
  }),
  Object.freeze({
    name: "claude",
    label: "Claude",
    mcpFormat: "json",
    mcpServerNameDefault: DEFAULT_MCP_SERVER_NAME,
    mcpInstallResultKey: "claudeMcp",
    doctorMcpRemediation: "agent-memory install-targets",
    supportsInjectPromptGate: true,
    getMcpPath: (targetCfg) => targetCfg?.mcpConfigPath ?? null,
    getExtensionPath: () => null,
    getMarkerPath: (targetCfg) => targetCfg?.claudeFile ?? null,
    getDetectDirs: (targetCfg) => [targetCfg?.dir],
    getFallbackBaseDir: (targetCfg) => (targetCfg?.claudeFile ? path.dirname(targetCfg.claudeFile) : null),
    getDisplayLocation: (targetCfg) =>
      targetCfg?.claudeFile ?? targetCfg?.mcpConfigPath ?? targetCfg?.dir ?? "unset",
  }),
  Object.freeze({
    name: "codex",
    label: "Codex",
    mcpFormat: "toml",
    mcpServerNameDefault: DEFAULT_MCP_SERVER_NAME,
    mcpInstallResultKey: "codexMcp",
    doctorMcpRemediation: "agent-memory install-targets --target codex",
    supportsInjectPromptGate: true,
    getMcpPath: (targetCfg) => targetCfg?.configPath ?? null,
    getExtensionPath: () => null,
    getMarkerPath: (targetCfg) => targetCfg?.agentsFile ?? null,
    getDetectDirs: (targetCfg) => [targetCfg?.dir],
    getFallbackBaseDir: (targetCfg) => {
      if (targetCfg?.agentsFile) return path.dirname(targetCfg.agentsFile);
      if (targetCfg?.configPath) return path.dirname(targetCfg.configPath);
      return null;
    },
    getDisplayLocation: (targetCfg) =>
      targetCfg?.agentsFile ?? targetCfg?.configPath ?? targetCfg?.dir ?? "unset",
  }),
  Object.freeze({
    name: "cursor",
    label: "Cursor",
    mcpFormat: "json",
    mcpServerNameDefault: DEFAULT_MCP_SERVER_NAME,
    mcpInstallResultKey: "cursorMcp",
    doctorMcpRemediation: "agent-memory install-targets",
    supportsInjectPromptGate: false,
    getMcpPath: (targetCfg) => targetCfg?.mcpConfigPath ?? null,
    getExtensionPath: () => null,
    getMarkerPath: () => null,
    getDetectDirs: (targetCfg) => [targetCfg?.dir],
    getFallbackBaseDir: (targetCfg) =>
      targetCfg?.mcpConfigPath ? path.dirname(targetCfg.mcpConfigPath) : null,
    getDisplayLocation: (targetCfg) => targetCfg?.mcpConfigPath ?? targetCfg?.dir ?? "unset",
  }),
]);

export const KNOWN_TARGETS = Object.freeze(TARGET_REGISTRY.map((spec) => spec.name));

const TARGET_SPEC_MAP = new Map(TARGET_REGISTRY.map((spec) => [spec.name, spec]));

export function getTargetSpec(targetName) {
  return TARGET_SPEC_MAP.get(targetName) ?? null;
}

export function normalizeTargetSelection(rawTargets) {
  if (rawTargets === null || rawTargets === undefined) return null;
  const rawList = Array.isArray(rawTargets) ? rawTargets : [rawTargets];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    for (const part of String(item ?? "").split(",")) {
      const name = part.trim().toLowerCase();
      if (!name) continue;
      if (!TARGET_SPEC_MAP.has(name)) {
        throw new Error(
          `Unknown target "${part.trim()}". Valid targets: ${KNOWN_TARGETS.join(", ")}`,
        );
      }
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

export function dirExists(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Check whether an existing installation directory is present on disk for `--detect`.
 *
 * Semantic note vs `resolveTargetBaseDir`:
 * `isTargetConfigDirDetected` answers "is this agent installed anywhere we expect?"
 * For targets with split config layouts like `antigravity` (which keeps `mcp_config.json`
 * under a nested config directory and `GEMINI.md` in its parent/gemini directory), it checks
 * whether *any* of the target's known config directories exist. By contrast,
 * `resolveTargetBaseDir` resolves a single canonical root directory used for `auto`-mode
 * presence gating and skip diagnostics.
 */
export function isTargetConfigDirDetected(cfg, targetName) {
  const spec = getTargetSpec(targetName);
  if (!spec) return false;
  const targetCfg = cfg.targets?.[targetName];
  return spec.getDetectDirs(targetCfg).some((dirPath) => dirExists(dirPath));
}

/**
 * Resolve the single canonical base directory for a target used by `auto`-mode gating.
 *
 * Semantic note vs `isTargetConfigDirDetected`:
 * Prefers an explicit `targetCfg.dir` first; otherwise falls back to a target-specific
 * root path (for `antigravity`, preferring `dirname(geminiFile)` and only falling back to
 * `mcpConfigPath` with a trailing `config/` segment stripped so the base dir represents the
 * agent root rather than the nested config subdirectory).
 */
export function resolveTargetBaseDir(name, targetCfg) {
  if (!targetCfg || typeof targetCfg !== "object") return null;
  if (targetCfg.dir) return targetCfg.dir;
  const spec = getTargetSpec(name);
  return spec ? spec.getFallbackBaseDir(targetCfg) : null;
}

export function shouldSkipMissingTarget(name, targetCfg, { force = false } = {}) {
  const mode = getTargetMode(targetCfg, false);
  if (mode === false) return { disabled: true, skip: true, reason: "disabled", baseDir: null };
  const baseDir = resolveTargetBaseDir(name, targetCfg);
  if (mode === "auto" && !force && !dirExists(baseDir)) {
    return {
      disabled: false,
      skip: true,
      baseDir,
      reason: `agent directory not found (${baseDir}); pass --force or set targets.${name}.enable = true to create`,
    };
  }
  return { disabled: false, skip: false, baseDir, reason: null };
}

export function getTargetMcpServerName(spec, targetCfg) {
  return targetCfg?.mcpServerName || spec?.mcpServerNameDefault || DEFAULT_MCP_SERVER_NAME;
}

export function getTargetMarkerPath(spec, targetCfg) {
  if (!spec || !targetCfg) return null;
  if (spec.supportsInjectPromptGate && targetCfg.injectPrompt === false) return null;
  return spec.getMarkerPath(targetCfg);
}

export function getTargetDisplayLocation(name, targetCfg) {
  const spec = getTargetSpec(name);
  if (spec) return spec.getDisplayLocation(targetCfg);
  return (
    targetCfg?.memoryFile ??
    targetCfg?.agentsFile ??
    targetCfg?.claudeFile ??
    targetCfg?.geminiFile ??
    targetCfg?.mcpConfigPath ??
    targetCfg?.configPath ??
    targetCfg?.dir ??
    "unset"
  );
}

export function enabledMarkerTargets(cfg) {
  const list = [];
  for (const spec of TARGET_REGISTRY) {
    const targetCfg = cfg.targets?.[spec.name];
    if (!isEnabled(targetCfg, false)) continue;
    const markerPath = getTargetMarkerPath(spec, targetCfg);
    if (markerPath) {
      list.push([spec.name, markerPath, targetCfg]);
    }
  }
  return list;
}

export function runTargetStep(filePath, fn) {
  try {
    return fn();
  } catch (err) {
    return {
      path: filePath,
      changed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
