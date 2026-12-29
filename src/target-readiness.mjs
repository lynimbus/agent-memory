/**
 * Strictly read-only target readiness inspection shared by `status` and `config`.
 *
 * Guardrails:
 *   - Never creates directories, files, or lock state.
 *   - Keeps imports lightweight (no sqlite, worker_threads, store, or doctor) so
 *     `agent-memory config` stays fast and avoids loading heavy runtime modules.
 */

import fs from "node:fs";
import path from "node:path";

import { getTargetMode, isEnabled } from "./config.mjs";

export const KNOWN_TARGETS = Object.freeze([
  "alma",
  "pi",
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "vscode",
  "windsurf",
]);

function pathExists(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

export function dirExists(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function isTargetConfigDirDetected(cfg, targetName) {
  switch (targetName) {
    case "alma":
      return dirExists(cfg?.targets?.alma?.dir);
    case "pi":
      return dirExists(cfg?.targets?.pi?.dir);
    case "antigravity": {
      const mcpDir = cfg?.targets?.antigravity?.mcpConfigPath
        ? path.dirname(cfg.targets.antigravity.mcpConfigPath)
        : null;
      const geminiDir = cfg?.targets?.antigravity?.geminiFile
        ? path.dirname(cfg.targets.antigravity.geminiFile)
        : null;
      return dirExists(mcpDir) || dirExists(geminiDir);
    }
    case "claude":
      return dirExists(cfg?.targets?.claude?.dir);
    case "codex":
      return dirExists(cfg?.targets?.codex?.dir);
    case "cursor":
      return dirExists(cfg?.targets?.cursor?.dir);
    case "vscode":
      return dirExists(cfg?.targets?.vscode?.dir);
    case "windsurf":
      return dirExists(cfg?.targets?.windsurf?.dir);
    default:
      return false;
  }
}

export function formatTargetReadinessLabel(mode, detected) {
  if (mode === "auto") {
    if (detected === true) return "auto (detected)";
    if (detected === false) return "auto (not detected)";
    return "auto";
  }
  if (mode === true) return "enabled";
  return "disabled";
}

function buildTargetPathDetails(targetName, section) {
  switch (targetName) {
    case "alma":
      return {
        dir: section?.dir ?? null,
        dirExists: pathExists(section?.dir),
        memoryFile: section?.memoryFile ?? null,
        memoryFileExists: pathExists(section?.memoryFile),
      };
    case "pi":
      return {
        dir: section?.dir ?? null,
        dirExists: pathExists(section?.dir),
        agentsFile: section?.agentsFile ?? null,
        agentsFileExists: pathExists(section?.agentsFile),
      };
    case "antigravity":
      return {
        geminiFile: section?.geminiFile ?? null,
        geminiFileExists: pathExists(section?.geminiFile),
        mcpConfigPath: section?.mcpConfigPath ?? null,
        mcpConfigExists: pathExists(section?.mcpConfigPath),
      };
    case "claude":
      return {
        dir: section?.dir ?? null,
        dirExists: pathExists(section?.dir),
        claudeFile: section?.claudeFile ?? null,
        claudeFileExists: pathExists(section?.claudeFile),
        mcpConfigPath: section?.mcpConfigPath ?? null,
        mcpConfigExists: pathExists(section?.mcpConfigPath),
      };
    case "codex":
      return {
        dir: section?.dir ?? null,
        dirExists: pathExists(section?.dir),
        agentsFile: section?.agentsFile ?? null,
        agentsFileExists: pathExists(section?.agentsFile),
        configPath: section?.configPath ?? null,
        configExists: pathExists(section?.configPath),
      };
    case "cursor":
      return {
        dir: section?.dir ?? null,
        dirExists: pathExists(section?.dir),
        rulesFile: section?.rulesFile ?? null,
        rulesFileExists: pathExists(section?.rulesFile),
        mcpConfigPath: section?.mcpConfigPath ?? null,
        mcpConfigExists: pathExists(section?.mcpConfigPath),
      };
    case "vscode":
      return {
        dir: section?.dir ?? null,
        dirExists: pathExists(section?.dir),
        instructionsFile: section?.instructionsFile ?? null,
        instructionsFileExists: pathExists(section?.instructionsFile),
        mcpConfigPath: section?.mcpConfigPath ?? null,
        mcpConfigExists: pathExists(section?.mcpConfigPath),
      };
    case "windsurf":
      return {
        dir: section?.dir ?? null,
        dirExists: pathExists(section?.dir),
        rulesFile: section?.rulesFile ?? null,
        rulesFileExists: pathExists(section?.rulesFile),
        mcpConfigPath: section?.mcpConfigPath ?? null,
        mcpConfigExists: pathExists(section?.mcpConfigPath),
      };
    default:
      return {};
  }
}

export function inspectTarget(cfg, targetName) {
  const section = cfg?.targets?.[targetName] ?? null;
  const mode = getTargetMode(section, false);
  const enabled = isEnabled(section, false);
  const detected = isTargetConfigDirDetected(cfg, targetName);
  const readiness = formatTargetReadinessLabel(mode, detected);
  return {
    mode,
    enabled,
    detected,
    readiness,
    ...buildTargetPathDetails(targetName, section),
  };
}

export function inspectTargets(cfg) {
  const out = {};
  for (const targetName of KNOWN_TARGETS) {
    out[targetName] = inspectTarget(cfg, targetName);
  }
  return out;
}
