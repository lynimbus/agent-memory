/**
 * Target integration installation and uninstallation orchestration.
 */

import fs from "node:fs";

import { isEnabled } from "../config.mjs";
import { atomicWriteText, existingFileMode } from "../utils.mjs";
import {
  configureAlmaAutoRetrieve,
  resolveAlmaSnapshotPath,
  restoreAlmaSettingsSnapshot,
} from "./alma.mjs";
import { removeCodexMcpToml, upsertCodexMcpToml } from "./codex-toml.mjs";
import { syncMarkerFile } from "./markers.mjs";
import { removeMcpJsonEntry, upsertMcpJson } from "./mcp-json.mjs";
import {
  KNOWN_TARGETS,
  TARGET_REGISTRY,
  enabledMarkerTargets,
  getTargetMcpServerName,
  isTargetConfigDirDetected,
  normalizeTargetSelection,
  runTargetStep,
  shouldSkipMissingTarget,
} from "./registry.mjs";

const PI_EXTENSION_TIMEOUT_HEADROOM_MS = 2500;
const DEFAULT_RECOMMENDER_TIMEOUT_MS = 4500;

export function derivePiExtensionTimeoutMs(cfg) {
  const raw = Number(cfg?.recommender?.timeoutMs);
  const recommenderTimeoutMs =
    Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_RECOMMENDER_TIMEOUT_MS;
  return recommenderTimeoutMs + PI_EXTENSION_TIMEOUT_HEADROOM_MS;
}

function resolveInstallTargetSet(cfg, { targets = null, detect = false } = {}) {
  const requested = normalizeTargetSelection(targets);
  if (requested && requested.length > 0) {
    return {
      selected: new Set(detect ? requested.filter((t) => isTargetConfigDirDetected(cfg, t)) : requested),
      explicitlySelected: true,
    };
  }
  if (detect) {
    return {
      selected: new Set(KNOWN_TARGETS.filter((t) => isTargetConfigDirDetected(cfg, t))),
      explicitlySelected: true,
    };
  }
  return {
    selected: new Set(KNOWN_TARGETS.filter((t) => isEnabled(cfg.targets?.[t], false))),
    explicitlySelected: false,
  };
}

function makeSkippedResult(filePath, reason, dryRun) {
  return {
    ...(filePath !== undefined ? { path: filePath } : {}),
    changed: false,
    skipped: true,
    reason,
    ...(dryRun ? { dryRun: true } : {}),
  };
}

function installPiExtensionFile(extDest, piExtensionSrc, cfg, { cliCommand, mcpCommand, dryRun }) {
  const piTimeoutMs = derivePiExtensionTimeoutMs(cfg);
  return runTargetStep(extDest, () => {
    const raw = fs
      .readFileSync(piExtensionSrc, "utf8")
      .replaceAll("__AGENT_MEMORY_CLI__", () => cliCommand)
      .replaceAll("__AGENT_MEMORY_MCP__", () => mcpCommand)
      .replaceAll("__AGENT_MEMORY_PI_TIMEOUT_MS__", () => String(piTimeoutMs));
    const prev = fs.existsSync(extDest) ? fs.readFileSync(extDest, "utf8") : null;
    if (prev === raw) {
      return { path: extDest, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
    }
    if (dryRun) {
      return { path: extDest, changed: true, dryRun: true, action: prev === null ? "create" : "update" };
    }
    const mode = existingFileMode(extDest);
    atomicWriteText(extDest, raw, mode !== undefined ? { mode } : undefined);
    return { path: extDest, changed: true };
  });
}

function uninstallPiExtensionFile(extDest, { dryRun }) {
  return runTargetStep(extDest, () => {
    if (!fs.existsSync(extDest)) {
      return { path: extDest, changed: false, ...(dryRun ? { dryRun: true, action: "absent" } : {}) };
    }
    if (dryRun) {
      return { path: extDest, changed: true, dryRun: true, action: "remove" };
    }
    fs.unlinkSync(extDest);
    return { path: extDest, changed: true, removed: true };
  });
}

async function installTargetBySpec(spec, cfg, targetCfg, ctx, out) {
  const { explicitlySelected, force, dryRun, mcpEntry, removeLegacyAlmaMemory, fetchImpl, snapshotPath } = ctx;
  const check = explicitlySelected ? { skip: false } : shouldSkipMissingTarget(spec.name, targetCfg, { force });

  if (spec.extensionInstallResultKey) {
    if (!ctx.piExtensionSrc || !fs.existsSync(ctx.piExtensionSrc)) return;
    const extDest = spec.getExtensionPath(targetCfg);
    out[spec.extensionInstallResultKey] = check.skip
      ? makeSkippedResult(extDest, check.reason, dryRun)
      : installPiExtensionFile(extDest, ctx.piExtensionSrc, cfg, ctx);
    return;
  }

  const mcpPath = spec.getMcpPath(targetCfg);
  if (check.skip) {
    out[spec.mcpInstallResultKey] = makeSkippedResult(mcpPath, check.reason, dryRun);
    if (spec.hasAlmaSettings) {
      out.almaSettings = { skipped: true, reason: check.reason, ...(dryRun ? { dryRun: true } : {}) };
    }
    return;
  }

  const serverName = getTargetMcpServerName(spec, targetCfg);
  if (spec.mcpFormat === "toml") {
    out[spec.mcpInstallResultKey] = runTargetStep(mcpPath, () =>
      upsertCodexMcpToml(mcpPath, serverName, mcpEntry, { dryRun }),
    );
    return;
  }

  const removeKeys = spec.hasAlmaSettings && removeLegacyAlmaMemory ? ["alma-memory"] : [];
  out[spec.mcpInstallResultKey] = runTargetStep(mcpPath, () =>
    upsertMcpJson(mcpPath, serverName, mcpEntry, { removeKeys, dryRun }),
  );
  if (spec.hasAlmaSettings) {
    out.almaSettings = await configureAlmaAutoRetrieve(targetCfg, { fetchImpl, snapshotPath, dryRun });
  }
}

async function uninstallTargetBySpec(spec, targetCfg, { fetchImpl, snapshotPath, dryRun }, out) {
  if (spec.extensionInstallResultKey) {
    const extDest = spec.getExtensionPath(targetCfg);
    out[spec.extensionInstallResultKey] = uninstallPiExtensionFile(extDest, { dryRun });
    return;
  }

  const mcpPath = spec.getMcpPath(targetCfg);
  const serverName = getTargetMcpServerName(spec, targetCfg);
  if (spec.mcpFormat === "toml") {
    out[spec.mcpInstallResultKey] = runTargetStep(mcpPath, () =>
      removeCodexMcpToml(mcpPath, serverName, { dryRun }),
    );
    return;
  }

  out[spec.mcpInstallResultKey] = runTargetStep(mcpPath, () =>
    removeMcpJsonEntry(mcpPath, serverName, { dryRun }),
  );
  if (spec.hasAlmaSettings) {
    out.almaSettings = await restoreAlmaSettingsSnapshot(targetCfg, { fetchImpl, snapshotPath, dryRun });
  }
}

export async function installTargetIntegrations(
  cfg,
  {
    mcpCommand = "agent-memory-mcp",
    cliCommand = "agent-memory",
    piExtensionSrc = null,
    fetchImpl = fetch,
    dryRun = false,
    force = false,
    removeLegacyAlmaMemory = false,
    targets = null,
    detect = false,
  } = {},
) {
  const out = dryRun ? { dryRun: true } : {};
  const { selected, explicitlySelected } = resolveInstallTargetSet(cfg, { targets, detect });
  const ctx = {
    explicitlySelected,
    force,
    dryRun,
    cliCommand,
    mcpCommand,
    piExtensionSrc,
    removeLegacyAlmaMemory,
    fetchImpl,
    snapshotPath: resolveAlmaSnapshotPath(cfg),
    mcpEntry: { command: mcpCommand, args: [] },
  };

  for (const spec of TARGET_REGISTRY) {
    const targetCfg = cfg.targets?.[spec.name];
    if (!selected.has(spec.name) || !targetCfg) continue;
    await installTargetBySpec(spec, cfg, targetCfg, ctx, out);
  }

  return out;
}

export async function uninstallTargetIntegrations(cfg, { fetchImpl = fetch, dryRun = false } = {}) {
  const out = { ...(dryRun ? { dryRun: true } : {}), markers: {} };
  const snapshotPath = resolveAlmaSnapshotPath(cfg);

  for (const [name, targetPath] of enabledMarkerTargets(cfg)) {
    if (!fs.existsSync(targetPath)) {
      out.markers[name] = {
        path: targetPath,
        changed: false,
        ...(dryRun ? { dryRun: true, action: "absent" } : {}),
      };
      continue;
    }
    out.markers[name] = runTargetStep(targetPath, () => syncMarkerFile(targetPath, "", { dryRun }));
  }

  for (const spec of TARGET_REGISTRY) {
    const targetCfg = cfg.targets?.[spec.name];
    if (!isEnabled(targetCfg, false)) continue;
    await uninstallTargetBySpec(spec, targetCfg, { fetchImpl, snapshotPath, dryRun }, out);
  }

  return out;
}
