/**
 * Read-only target integration diagnostics reusing the shared target registry,
 * Codex TOML state machine, MCP JSON validator, and marker block inspector.
 */

import fs from "node:fs";

import { isEnabled } from "../config.mjs";
import { inspectCodexMcpTomlContent } from "../targets/codex-toml.mjs";
import { inspectMcpJson } from "../targets/mcp-json.mjs";
import {
  TARGET_REGISTRY,
  getTargetMarkerPath,
  getTargetMcpServerName,
} from "../targets/registry.mjs";
import { MARKER_BEGIN, MARKER_END, inspectMarkerBlock } from "../utils.mjs";
import { makeCheck } from "./config-view.mjs";

export function checkMcpConfig(id, targetLabel, jsonPath, serverName) {
  const result = inspectMcpJson(jsonPath, serverName);
  if (result.status === "missing") {
    return makeCheck(id, "targets", "warn", `${targetLabel} MCP config not found: ${jsonPath}`, {
      path: jsonPath,
      remediation: "agent-memory install-targets",
    });
  }
  if (result.status === "unreadable") {
    return makeCheck(id, "targets", "fail", `${targetLabel} MCP config is unreadable: ${result.error}`, {
      path: jsonPath,
      remediation: `Check read permissions on "${jsonPath}".`,
    });
  }
  if (result.status === "empty") {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP config is empty; server "${serverName}" is not registered`,
      { path: jsonPath, remediation: "agent-memory install-targets" },
    );
  }
  if (result.status === "invalid_json") {
    return makeCheck(id, "targets", "fail", `${targetLabel} MCP config contains invalid JSON: ${result.error}`, {
      path: jsonPath,
      remediation: `Fix JSON syntax in "${jsonPath}" and run \`agent-memory install-targets\`.`,
    });
  }
  if (result.status === "invalid_root") {
    return makeCheck(id, "targets", "fail", `${targetLabel} MCP config root must be a JSON object`, {
      path: jsonPath,
      remediation: `Fix "${jsonPath}" so its root is a JSON object, then run \`agent-memory install-targets\`.`,
    });
  }
  if (result.status === "missing_server") {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP server "${serverName}" is not registered in ${jsonPath}`,
      { path: jsonPath, remediation: "agent-memory install-targets" },
    );
  }
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} MCP server "${serverName}" registered (${result.server.command})`,
    { path: jsonPath },
  );
}

export function checkMarkerFile(id, targetLabel, filePath) {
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
    return makeCheck(id, "targets", "fail", `${targetLabel} memory file is unreadable: ${err?.message || err}`, {
      path: filePath,
      remediation: `Check read permissions on "${filePath}".`,
    });
  }

  const inspection = inspectMarkerBlock(content);
  const repairRemediation = `Repair the agent-memory marker block in "${filePath}" and run \`agent-memory inject\`.`;

  if (inspection.status === "unmatched_begin") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has unmatched ${MARKER_BEGIN} without ${MARKER_END}`,
      { path: filePath, remediation: repairRemediation },
    );
  }
  if (inspection.status === "stray_end") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has stray ${MARKER_END} without ${MARKER_BEGIN}`,
      { path: filePath, remediation: repairRemediation },
    );
  }
  if (inspection.status === "end_before_begin") {
    return makeCheck(
      id,
      "targets",
      "fail",
      `${targetLabel} memory file has ${MARKER_END} before ${MARKER_BEGIN}`,
      { path: filePath, remediation: repairRemediation },
    );
  }
  if (inspection.status === "valid") {
    return makeCheck(id, "targets", "pass", `${targetLabel} marker block is valid: ${filePath}`, {
      path: filePath,
    });
  }
  return makeCheck(
    id,
    "targets",
    "warn",
    `${targetLabel} memory file exists without an agent-memory marker block yet`,
    { path: filePath, remediation: "agent-memory inject" },
  );
}

export function checkCodexMcpToml(
  id,
  targetLabel,
  tomlPath,
  serverName,
  remediation = "agent-memory install-targets --target codex",
) {
  if (!tomlPath || !fs.existsSync(tomlPath)) {
    return makeCheck(id, "targets", "warn", `${targetLabel} MCP config not found: ${tomlPath}`, {
      path: tomlPath,
      remediation,
    });
  }
  let raw;
  try {
    raw = fs.readFileSync(tomlPath, "utf8");
  } catch (err) {
    return makeCheck(id, "targets", "fail", `${targetLabel} MCP config is unreadable: ${err?.message || err}`, {
      path: tomlPath,
      remediation: `Check read permissions on "${tomlPath}".`,
    });
  }
  const { found, command } = inspectCodexMcpTomlContent(raw, serverName);
  if (!found || !command) {
    return makeCheck(
      id,
      "targets",
      "warn",
      `${targetLabel} MCP server "${serverName}" is not registered in ${tomlPath}`,
      { path: tomlPath, remediation },
    );
  }
  return makeCheck(
    id,
    "targets",
    "pass",
    `${targetLabel} MCP server "${serverName}" registered (${command})`,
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

export function checkTargets(cfg) {
  const checks = [];
  for (const spec of TARGET_REGISTRY) {
    const targetCfg = cfg.targets?.[spec.name];
    if (!isEnabled(targetCfg, false)) continue;

    if (spec.extensionInstallResultKey) {
      checks.push(checkPiExtension(spec.getExtensionPath(targetCfg)));
    } else if (spec.mcpFormat === "toml") {
      const tomlPath = spec.getMcpPath(targetCfg);
      const serverName = getTargetMcpServerName(spec, targetCfg);
      checks.push(
        checkCodexMcpToml(
          `target.${spec.name}.mcp`,
          spec.label,
          tomlPath,
          serverName,
          spec.doctorMcpRemediation,
        ),
      );
    } else if (spec.mcpFormat === "json") {
      const mcpPath = spec.getMcpPath(targetCfg);
      const serverName = getTargetMcpServerName(spec, targetCfg);
      checks.push(checkMcpConfig(`target.${spec.name}.mcp`, spec.label, mcpPath, serverName));
    }

    const markerPath = getTargetMarkerPath(spec, targetCfg);
    if (markerPath) {
      checks.push(checkMarkerFile(`target.${spec.name}.markers`, spec.label, markerPath));
    }
  }
  return checks;
}
