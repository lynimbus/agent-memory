/**
 * Unified target metadata table and read-only target integration diagnostics.
 * Shared between `checkTargets` and `applyDoctorFixes` to prevent validation drift.
 */

import fs from "node:fs";
import path from "node:path";

import {
  estimateTokens,
  inspectCodexMcpToml,
  resolveTargetMaxBytes,
  resolveTargetProfile,
  shouldSkipMissingTarget,
  TARGET_HOST_SAFETY_BYTES,
} from "../targets.mjs";
import { inspectMarkerBlock, MARKER_BEGIN, MARKER_END } from "../utils.mjs";
import { makeCheck } from "./sqlite.mjs";

function checkMcpConfig(id, targetLabel, jsonPath, serverName) {
  if (!jsonPath || !fs.existsSync(jsonPath)) {
    return makeCheck(id, "targets", "warn", `${targetLabel} MCP config not found: ${jsonPath}`, {
      path: jsonPath,
      remediation: "agent-memory install-targets",
    });
  }
  let raw;
  try {
    raw = fs.readFileSync(jsonPath, "utf8").trim();
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config is unreadable: ${err?.message || err}`,
      {
        path: jsonPath,
        remediation: `Check read permissions on "${jsonPath}".`,
      },
    );
  }
  if (!raw) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP config is empty; server "${serverName}" is not registered`,
      {
        path: jsonPath,
        remediation: "agent-memory install-targets",
      },
    );
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config contains invalid JSON: ${err?.message || err}`,
      {
        path: jsonPath,
        remediation: `Fix JSON syntax in "${jsonPath}" and run \`agent-memory install-targets\`.`,
      },
    );
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return makeCheck(id, "targets", "fail", `${targetLabel} MCP config root must be a JSON object`, {
      path: jsonPath,
      remediation: `Fix "${jsonPath}" so its root is a JSON object, then run \`agent-memory install-targets\`.`,
    });
  }
  const server =
    doc.mcpServers && typeof doc.mcpServers === "object" ? doc.mcpServers[serverName] : null;
  if (!server || typeof server !== "object" || !server.command) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP server "${serverName}" is not registered in ${jsonPath}`,
      {
        path: jsonPath,
        remediation: "agent-memory install-targets",
      },
    );
  }
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} MCP server "${serverName}" registered (${server.command})`,
    { path: jsonPath },
  );
}

function checkMarkerFile(id, targetLabel, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return makeCheck(id, "targets", "warn", `${targetLabel} memory file not found: ${filePath}`, {
      path: filePath,
      remediation: "agent-memory inject",
    });
  }
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file is unreadable: ${err?.message || err}`,
      {
        path: filePath,
        remediation: `Check read permissions on "${filePath}".`,
      },
    );
  }
  const marker = inspectMarkerBlock(content);

  if (marker.status === "unmatched_begin") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has unmatched ${MARKER_BEGIN} without ${MARKER_END}`,
      {
        path: filePath,
        remediation: `Repair the agent-memory marker block in "${filePath}" and run \`agent-memory inject\`.`,
      },
    );
  }
  if (marker.status === "stray_end") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has stray ${MARKER_END} without ${MARKER_BEGIN}`,
      {
        path: filePath,
        remediation: `Repair the agent-memory marker block in "${filePath}" and run \`agent-memory inject\`.`,
      },
    );
  }
  if (marker.status === "reversed") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has ${MARKER_END} before ${MARKER_BEGIN}`,
      {
        path: filePath,
        remediation: `Repair the agent-memory marker block in "${filePath}" and run \`agent-memory inject\`.`,
      },
    );
  }
  if (marker.status === "valid") {
    return makeCheck(id, "targets", "pass", `${targetLabel} marker block is valid: ${filePath}`, {
      path: filePath,
    });
  }
  return makeCheck(
    id,
    "targets",
    "warn",
    `${targetLabel} memory file exists without an agent-memory marker block yet`,
    {
      path: filePath,
      remediation: "agent-memory inject",
    },
  );
}

function validateBasicTomlSyntax(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  let inMulti = null;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    const trimmed = line.trim();

    if (!inMulti) {
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (bracketDepth === 0 && braceDepth === 0) {
        if (trimmed.startsWith("[")) {
          const isArrayTable = trimmed.startsWith("[[");
          const closeToken = isArrayTable ? "]]" : "]";
          const openLen = isArrayTable ? 2 : 1;
          let inQuote = null;
          let escaped = false;
          let closeIdx = -1;
          for (let i = openLen; i < trimmed.length; i += 1) {
            const ch = trimmed[i];
            if (inQuote === '"') {
              if (escaped) escaped = false;
              else if (ch === "\\") escaped = true;
              else if (ch === '"') inQuote = null;
            } else if (inQuote === "'") {
              if (ch === "'") inQuote = null;
            } else if (ch === '"' || ch === "'") {
              inQuote = ch;
            } else if (ch === "#") {
              break;
            } else if (trimmed.startsWith(closeToken, i)) {
              closeIdx = i;
              break;
            }
          }
          if (closeIdx === -1) {
            return { ok: false, error: `unclosed table header on line ${lineNo}` };
          }
          const inner = trimmed.slice(openLen, closeIdx).trim();
          const after = trimmed.slice(closeIdx + closeToken.length).trim();
          if (!inner || (after && !after.startsWith("#"))) {
            return { ok: false, error: `malformed table header on line ${lineNo}` };
          }
          continue;
        }
        if (!trimmed.includes("=")) {
          return { ok: false, error: `expected key = value or table header on line ${lineNo}` };
        }
      }
    }

    let i = 0;
    while (i < line.length) {
      if (inMulti) {
        if (inMulti === '"""' && line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line.startsWith(inMulti, i)) {
          inMulti = null;
          i += 3;
          continue;
        }
        i += 1;
        continue;
      }
      const ch = line[i];
      if (ch === "#") break;
      if (line.startsWith('"""', i)) {
        inMulti = '"""';
        i += 3;
        continue;
      }
      if (line.startsWith("'''", i)) {
        inMulti = "'''";
        i += 3;
        continue;
      }
      if (ch === '"') {
        i += 1;
        let closed = false;
        while (i < line.length) {
          if (line[i] === "\\") i += 2;
          else if (line[i] === '"') {
            i += 1;
            closed = true;
            break;
          } else {
            i += 1;
          }
        }
        if (!closed) {
          return { ok: false, error: `unclosed double-quoted string on line ${lineNo}` };
        }
        continue;
      }
      if (ch === "'") {
        const end = line.indexOf("'", i + 1);
        if (end === -1) {
          return { ok: false, error: `unclosed single-quoted string on line ${lineNo}` };
        }
        i = end + 1;
        continue;
      }
      if (ch === "[") bracketDepth += 1;
      else if (ch === "]") {
        bracketDepth -= 1;
        if (bracketDepth < 0) {
          return { ok: false, error: `unexpected ']' on line ${lineNo}` };
        }
      } else if (ch === "{") braceDepth += 1;
      else if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth < 0) {
          return { ok: false, error: `unexpected '}' on line ${lineNo}` };
        }
      }
      i += 1;
    }
  }

  if (inMulti) return { ok: false, error: `unclosed multiline string (${inMulti})` };
  if (bracketDepth !== 0) return { ok: false, error: "unclosed array bracket '['" };
  if (braceDepth !== 0) return { ok: false, error: "unclosed inline table brace '{'" };
  return { ok: true };
}

function checkCodexMcpToml(id, targetLabel, tomlPath, serverName) {
  if (!tomlPath || !fs.existsSync(tomlPath)) {
    return makeCheck(id, "targets", "warn", `${targetLabel} MCP config not found: ${tomlPath}`, {
      path: tomlPath,
      remediation: "agent-memory install-targets --target codex",
    });
  }
  let raw;
  try {
    raw = fs.readFileSync(tomlPath, "utf8");
  } catch (err) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config is unreadable: ${err?.message || err}`,
      {
        path: tomlPath,
        remediation: `Check read permissions on "${tomlPath}".`,
      },
    );
  }
  const syntax = validateBasicTomlSyntax(raw);
  if (!syntax.ok) {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} MCP config contains invalid TOML: ${syntax.error}`,
      {
        path: tomlPath,
        remediation: `Fix TOML syntax in "${tomlPath}" and run \`agent-memory install-targets --target codex\`.`,
      },
    );
  }
  const { found, command: commandValue } = inspectCodexMcpToml(raw, serverName);
  if (!found || !commandValue) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP server "${serverName}" is not registered in ${tomlPath}`,
      {
        path: tomlPath,
        remediation: "agent-memory install-targets --target codex",
      },
    );
  }
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} MCP server "${serverName}" registered (${commandValue})`,
    { path: tomlPath },
  );
}

function checkPiExtension(extPath) {
  if (!extPath || !fs.existsSync(extPath)) {
    return makeCheck("target.pi.extension", "targets", "warn", `Pi extension not installed: ${extPath}`, {
      path: extPath,
      remediation: "agent-memory install-targets",
    });
  }
  try {
    fs.accessSync(extPath, fs.constants.R_OK);
    return makeCheck(
      "target.pi.extension",
      "targets",
      "pass",
      `Pi extension installed and readable: ${extPath}`,
      { path: extPath },
    );
  } catch (err) {
    return makeCheck(
      "target.pi.extension",
      "targets",
      "fail",
      `Pi extension exists but is unreadable: ${err?.message || err}`,
      {
        path: extPath,
        remediation: `Check read permissions on "${extPath}" or re-run \`agent-memory install-targets\`.`,
      },
    );
  }
}

function hasMcpJsonServerEntry(jsonPath, serverName) {
  if (!jsonPath || !fs.existsSync(jsonPath)) return false;
  try {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (!raw) return false;
    const doc = JSON.parse(raw);
    return Boolean(
      doc &&
        typeof doc === "object" &&
        !Array.isArray(doc) &&
        doc.mcpServers &&
        typeof doc.mcpServers === "object" &&
        Object.hasOwn(doc.mcpServers, serverName),
    );
  } catch {
    return false;
  }
}

function hasCodexTomlServerEntry(tomlPath, serverName) {
  if (!tomlPath || !fs.existsSync(tomlPath)) return false;
  try {
    const raw = fs.readFileSync(tomlPath, "utf8");
    const escaped = String(serverName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const headerRe = new RegExp(
      `^\\s*\\[\\s*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\s*\\]\\s*(?:#.*)?$`,
      "m",
    );
    return headerRe.test(raw);
  } catch {
    return false;
  }
}

function hasMarkerTag(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return inspectMarkerBlock(raw).status !== "missing";
  } catch {
    return false;
  }
}

function toUnmanagedTargetCheck(check, targetName, configPath) {
  const unmanagedRemediation = `Enable targets.${targetName} in "${configPath}" or run \`agent-memory uninstall-targets --target ${targetName}\``;
  if (check.status === "pass") {
    return makeCheck(
      check.id,
      "targets",
      "warn",
      `${check.message} (installed on disk but targets.${targetName} is disabled in config)`,
      {
        ...(check.path ? { path: check.path } : {}),
        unmanaged: true,
        remediation: unmanagedRemediation,
      },
    );
  }
  return makeCheck(
    check.id,
    "targets",
    check.status,
    `${check.message} (targets.${targetName} is disabled in config)`,
    {
      ...(check.path ? { path: check.path } : {}),
      unmanaged: true,
      remediation: check.remediation
        ? `${check.remediation} — or ${unmanagedRemediation}`
        : unmanagedRemediation,
    },
  );
}

function checkTargetBudget(id, targetLabel, targetName, targetCfg, filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const marker = inspectMarkerBlock(content);
  if (marker.status !== "valid") return null;

  const block = content.slice(marker.beginIndex, marker.endEnd);
  const bytes = Buffer.byteLength(block, "utf8");
  const fileBytes = Buffer.byteLength(content, "utf8");
  const chars = block.length;
  const estimatedTokens = estimateTokens(block);
  const profile = resolveTargetProfile(targetName, targetCfg);
  const maxBytes = resolveTargetMaxBytes(targetName, targetCfg);
  const hostSafetyMaxBytes = TARGET_HOST_SAFETY_BYTES[targetName] ?? null;

  const details = {
    path: filePath,
    profile,
    bytes,
    fileBytes,
    chars,
    estimatedTokens,
    maxBytes,
    hostSafetyMaxBytes,
  };

  if (hostSafetyMaxBytes !== null && (fileBytes > hostSafetyMaxBytes || bytes > hostSafetyMaxBytes)) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} [${profile}] ${bytes} B block / ${fileBytes} B file / ${chars} chars (~${estimatedTokens} tok) exceeds host safety threshold ${hostSafetyMaxBytes} B${maxBytes !== null ? ` (maxBytes: ${maxBytes} B)` : ""}`,
      {
        ...details,
        remediation: `Lower targets.${targetName}.maxBytes below ${hostSafetyMaxBytes} (or use profile: "compact") and run \`agent-memory inject\`.`,
      },
    );
  }
  if (maxBytes !== null && bytes > maxBytes) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} [${profile}] ${bytes} B / ${chars} chars (~${estimatedTokens} tok) exceeds maxBytes budget ${maxBytes} B`,
      {
        ...details,
        remediation: "agent-memory inject",
      },
    );
  }
  const budgetNote = maxBytes !== null ? `${bytes}/${maxBytes} B` : `${bytes} B`;
  const safetyNote = hostSafetyMaxBytes !== null ? `, host limit ${hostSafetyMaxBytes} B` : "";
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} [${profile}] ${chars} chars (~${estimatedTokens} tok) within budget (${budgetNote}${safetyNote})`,
    details,
  );
}

function getServerName(targetCfg) {
  return targetCfg.mcpServerName || "agent-memory";
}

function getAlmaMcpPath(targetCfg) {
  return targetCfg.dir ? path.join(targetCfg.dir, "mcp.json") : null;
}

function getPiExtensionPath(targetCfg) {
  return targetCfg.dir ? path.join(targetCfg.dir, "extensions", "agent-memory.ts") : null;
}

export const DOCTOR_TARGETS = Object.freeze([
  {
    name: "alma",
    label: "Alma",
    resultKey: "almaMcp",
    primaryCheckId: "target.alma.mcp",
    markerCheckId: "target.alma.markers",
    budgetCheckId: "target.alma.budget",
    respectsInjectPrompt: false,
    getPrimaryCheck: (targetCfg) =>
      checkMcpConfig("target.alma.mcp", "Alma", getAlmaMcpPath(targetCfg), getServerName(targetCfg)),
    hasUnmanagedPrimary: (targetCfg) =>
      hasMcpJsonServerEntry(getAlmaMcpPath(targetCfg), getServerName(targetCfg)),
    getMarkerPath: (targetCfg) => targetCfg.memoryFile,
  },
  {
    name: "antigravity",
    label: "Antigravity",
    resultKey: "antigravityMcp",
    primaryCheckId: "target.antigravity.mcp",
    markerCheckId: "target.antigravity.markers",
    budgetCheckId: "target.antigravity.budget",
    respectsInjectPrompt: false,
    getPrimaryCheck: (targetCfg) =>
      checkMcpConfig(
        "target.antigravity.mcp",
        "Antigravity",
        targetCfg.mcpConfigPath,
        getServerName(targetCfg),
      ),
    hasUnmanagedPrimary: (targetCfg) =>
      hasMcpJsonServerEntry(targetCfg.mcpConfigPath, getServerName(targetCfg)),
    getMarkerPath: (targetCfg) => targetCfg.geminiFile,
  },
  {
    name: "pi",
    label: "Pi",
    resultKey: "piExtension",
    primaryCheckId: "target.pi.extension",
    markerCheckId: "target.pi.markers",
    budgetCheckId: "target.pi.budget",
    respectsInjectPrompt: false,
    getPrimaryCheck: (targetCfg) => checkPiExtension(getPiExtensionPath(targetCfg)),
    hasUnmanagedPrimary: (targetCfg) => {
      const extPath = getPiExtensionPath(targetCfg);
      return Boolean(extPath && fs.existsSync(extPath));
    },
    getMarkerPath: (targetCfg) => targetCfg.agentsFile,
  },
  {
    name: "claude",
    label: "Claude",
    resultKey: "claudeMcp",
    primaryCheckId: "target.claude.mcp",
    markerCheckId: "target.claude.markers",
    budgetCheckId: "target.claude.budget",
    respectsInjectPrompt: true,
    getPrimaryCheck: (targetCfg) =>
      checkMcpConfig("target.claude.mcp", "Claude", targetCfg.mcpConfigPath, getServerName(targetCfg)),
    hasUnmanagedPrimary: (targetCfg) =>
      hasMcpJsonServerEntry(targetCfg.mcpConfigPath, getServerName(targetCfg)),
    getMarkerPath: (targetCfg) => targetCfg.claudeFile,
  },
  {
    name: "codex",
    label: "Codex",
    resultKey: "codexMcp",
    primaryCheckId: "target.codex.mcp",
    markerCheckId: "target.codex.markers",
    budgetCheckId: "target.codex.budget",
    respectsInjectPrompt: true,
    getPrimaryCheck: (targetCfg) =>
      checkCodexMcpToml("target.codex.mcp", "Codex", targetCfg.configPath, getServerName(targetCfg)),
    hasUnmanagedPrimary: (targetCfg) =>
      hasCodexTomlServerEntry(targetCfg.configPath, getServerName(targetCfg)),
    getMarkerPath: (targetCfg) => targetCfg.agentsFile,
  },
  {
    name: "cursor",
    label: "Cursor",
    resultKey: "cursorMcp",
    primaryCheckId: "target.cursor.mcp",
    markerCheckId: "target.cursor.markers",
    budgetCheckId: "target.cursor.budget",
    respectsInjectPrompt: true,
    getPrimaryCheck: (targetCfg) =>
      checkMcpConfig("target.cursor.mcp", "Cursor", targetCfg.mcpConfigPath, getServerName(targetCfg)),
    hasUnmanagedPrimary: (targetCfg) =>
      hasMcpJsonServerEntry(targetCfg.mcpConfigPath, getServerName(targetCfg)),
    getMarkerPath: (targetCfg) => targetCfg.rulesFile,
  },
]);

export function getActiveMarkerPath(def, targetCfg) {
  if (def.respectsInjectPrompt && targetCfg.injectPrompt === false) {
    return null;
  }
  return def.getMarkerPath(targetCfg) || null;
}

export function runTargetMarkerCheck(def, targetCfg) {
  const markerPath = getActiveMarkerPath(def, targetCfg);
  return markerPath ? checkMarkerFile(def.markerCheckId, def.label, markerPath) : null;
}

function checkSingleTarget(cfg, def) {
  const targetCfg = cfg.targets?.[def.name];
  if (!targetCfg) return [];

  const checks = [];
  const skip = shouldSkipMissingTarget(def.name, targetCfg);
  if (!skip.skip) {
    checks.push(def.getPrimaryCheck(targetCfg));
    const markerPath = getActiveMarkerPath(def, targetCfg);
    if (markerPath) {
      checks.push(checkMarkerFile(def.markerCheckId, def.label, markerPath));
      const budgetCheck = checkTargetBudget(
        def.budgetCheckId,
        def.label,
        def.name,
        targetCfg,
        markerPath,
      );
      if (budgetCheck) checks.push(budgetCheck);
    }
    return checks;
  }

  if (skip.disabled) {
    if (def.hasUnmanagedPrimary(targetCfg)) {
      checks.push(toUnmanagedTargetCheck(def.getPrimaryCheck(targetCfg), def.name, cfg.configPath));
    }
    const markerPath = def.getMarkerPath(targetCfg);
    if (hasMarkerTag(markerPath)) {
      checks.push(
        toUnmanagedTargetCheck(
          checkMarkerFile(def.markerCheckId, def.label, markerPath),
          def.name,
          cfg.configPath,
        ),
      );
    }
  }

  return checks;
}

export function checkTargets(cfg) {
  const checks = [];
  for (const def of DOCTOR_TARGETS) {
    checks.push(...checkSingleTarget(cfg, def));
  }
  return checks;
}
