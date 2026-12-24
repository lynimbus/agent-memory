/**
 * Target synchronization:
 *   1. Injects shared L0 (MEMORY.md) + L0.5 (RECENT.md) + L1 (INDEX.md) into Alma,
 *      Pi, and Antigravity using safe marker blocks that never disturb Magpie or
 *      user-authored rules.
 *   2. Registers the unified `agent-memory` MCP server in Alma and Antigravity.
 *   3. Installs the Pi side-model Recommender extension.
 */

import fs from "node:fs";
import path from "node:path";

import { getTargetMode, isEnabled } from "./config.mjs";
import { readCurrentMemory } from "./dreaming.mjs";
import { readExplicitMemoriesMarkdown } from "./explicit.mjs";
import { readRecentConversations } from "./recent.mjs";
import { atomicWriteText, upsertMarkerBlock } from "./utils.mjs";

const USAGE_NOTE =
  "> 跨 Agent 统一记忆（自动合成）：仅在与当前任务直接相关时自然融入，勿生硬提及“记忆中写着”；若与用户当下说法冲突，以当前表述为准。`Recent Conversations` 仅含近期用户原话且长消息以 `…` 截断，切勿替截断处补全或猜测精确数字/细节；需要完整原文、命令或报错时，请调用 L2 工具（`memory_search` / `memory_turns` / `memory_sql`）。";

export function buildSharedMemoryBlock(cfg, { memoryOverride = null } = {}) {
  const explicitMd = isEnabled(cfg.explicitMemories, true) ? readExplicitMemoriesMarkdown(cfg) : "";
  const { memoryMd, indexMd } = memoryOverride ?? readCurrentMemory(cfg);
  const recentMd = isEnabled(cfg.recentConversations) ? readRecentConversations(cfg) : "";
  if (!explicitMd && !memoryMd && !recentMd && !indexMd) return "";

  const parts = ["# Agent Memory (Unified L0/L1)", USAGE_NOTE];
  if (explicitMd) {
    parts.push(`## 置顶显式记忆 (Pinned Explicit Memories)\n\n${explicitMd}`);
  }
  if (memoryMd) parts.push(memoryMd);
  if (recentMd) {
    parts.push(
      `## 近期会话原文 (Recent Conversations · 仅用户消息，倒序，|||| 分隔)\n\n${recentMd}`,
    );
  }
  if (indexMd) parts.push(`## 近期历史目录 (L1 Index)\n\n${indexMd}`);
  return parts.join("\n\n");
}

function existingFileMode(filePath) {
  if (process.platform === "win32" || !fs.existsSync(filePath)) return undefined;
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return undefined;
  }
}

function syncMarkerFile(filePath, innerBody, { dryRun = false } = {}) {
  const exists = fs.existsSync(filePath);
  const prev = exists ? fs.readFileSync(filePath, "utf8") : "";
  const next = upsertMarkerBlock(prev, innerBody);
  if (next === prev) {
    return { path: filePath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    const action = !exists ? "create" : innerBody ? "update" : "clear";
    return { path: filePath, changed: true, dryRun: true, action };
  }
  const mode = existingFileMode(filePath);
  atomicWriteText(filePath, next, mode !== undefined ? { mode } : undefined);
  return { path: filePath, changed: true };
}

function runTargetStep(filePath, fn) {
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

function dirExists(dirPath) {
  if (!dirPath) return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveTargetBaseDir(name, targetCfg) {
  if (!targetCfg || typeof targetCfg !== "object") return null;
  if (targetCfg.dir) return targetCfg.dir;
  if (name === "alma" && targetCfg.memoryFile) return path.dirname(targetCfg.memoryFile);
  if (name === "pi" && targetCfg.agentsFile) return path.dirname(targetCfg.agentsFile);
  if (name === "antigravity") {
    if (targetCfg.geminiFile) return path.dirname(targetCfg.geminiFile);
    if (targetCfg.mcpConfigPath) {
      const parent = path.dirname(targetCfg.mcpConfigPath);
      return path.basename(parent) === "config" ? path.dirname(parent) : parent;
    }
  }
  return null;
}

function shouldSkipMissingTarget(name, targetCfg, { force = false } = {}) {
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

function enabledMarkerTargets(cfg) {
  const list = [];
  if (isEnabled(cfg.targets?.alma, false) && cfg.targets?.alma?.memoryFile) {
    list.push(["alma", cfg.targets.alma.memoryFile, cfg.targets.alma]);
  }
  if (isEnabled(cfg.targets?.pi, false) && cfg.targets?.pi?.agentsFile) {
    list.push(["pi", cfg.targets.pi.agentsFile, cfg.targets.pi]);
  }
  if (isEnabled(cfg.targets?.antigravity, false) && cfg.targets?.antigravity?.geminiFile) {
    list.push(["antigravity", cfg.targets.antigravity.geminiFile, cfg.targets.antigravity]);
  }
  return list;
}

export function injectTargets(
  cfg,
  { clearIfEmpty = true, dryRun = false, memoryOverride = null, force = false } = {},
) {
  const shared = buildSharedMemoryBlock(cfg, { memoryOverride });
  const results = {};
  const targets = enabledMarkerTargets(cfg);

  if (!shared) {
    if (!clearIfEmpty) {
      return {
        skipped: true,
        reason: "no explicit memories, MEMORY.md, RECENT.md, or INDEX.md yet",
        ...(dryRun ? { dryRun: true } : {}),
        results,
      };
    }
    for (const [name, targetPath] of targets) {
      if (fs.existsSync(targetPath)) {
        results[name] = runTargetStep(targetPath, () => syncMarkerFile(targetPath, "", { dryRun }));
      }
    }
    return {
      skipped: false,
      cleared: true,
      ...(dryRun ? { dryRun: true } : {}),
      results,
    };
  }

  for (const [name, targetPath, targetCfg] of targets) {
    const check = shouldSkipMissingTarget(name, targetCfg, { force });
    if (check.skip) {
      results[name] = {
        path: targetPath,
        changed: false,
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
      continue;
    }
    results[name] = runTargetStep(targetPath, () => syncMarkerFile(targetPath, shared, { dryRun }));
  }

  return {
    skipped: false,
    ...(dryRun ? { dryRun: true } : {}),
    results,
  };
}

function readMcpJson(jsonPath) {
  if (!fs.existsSync(jsonPath)) return { mcpServers: {} };
  const raw = fs.readFileSync(jsonPath, "utf8").trim();
  if (!raw) return { mcpServers: {} };
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(`Failed to parse MCP JSON at ${jsonPath}: ${reason}`, { cause: err });
    wrapped.code = "ERR_INVALID_MCP_JSON";
    wrapped.filePath = jsonPath;
    wrapped.reason = reason;
    throw wrapped;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    const reason = "root JSON value must be an object";
    const wrapped = new Error(`Failed to parse MCP JSON at ${jsonPath}: ${reason}`);
    wrapped.code = "ERR_INVALID_MCP_JSON";
    wrapped.filePath = jsonPath;
    wrapped.reason = reason;
    throw wrapped;
  }
  return doc;
}

function upsertMcpJson(jsonPath, serverName, entry, { removeKeys = [], dryRun = false } = {}) {
  const exists = fs.existsSync(jsonPath);
  const doc = readMcpJson(jsonPath);
  const servers =
    doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {};
  const removedKeys = [];
  for (const key of removeKeys) {
    if (key !== serverName && Object.prototype.hasOwnProperty.call(servers, key)) {
      delete servers[key];
      removedKeys.push(key);
    }
  }
  const prev = servers[serverName];
  if (removedKeys.length === 0 && JSON.stringify(prev) === JSON.stringify(entry)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return {
      path: jsonPath,
      changed: true,
      dryRun: true,
      action: exists ? "update" : "create",
      serverName,
      ...(removedKeys.length > 0 ? { removedKeys } : {}),
    };
  }
  servers[serverName] = entry;
  doc.mcpServers = servers;
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(doc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, ...(removedKeys.length > 0 ? { removedKeys } : {}) };
}

function removeMcpJsonEntry(jsonPath, serverName, { dryRun = false } = {}) {
  if (!fs.existsSync(jsonPath)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "absent" } : {}) };
  }
  const doc = readMcpJson(jsonPath);
  if (
    !doc.mcpServers ||
    typeof doc.mcpServers !== "object" ||
    Array.isArray(doc.mcpServers) ||
    !Object.prototype.hasOwnProperty.call(doc.mcpServers, serverName)
  ) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return { path: jsonPath, changed: true, dryRun: true, action: "remove", serverName };
  }
  const servers = { ...doc.mcpServers };
  delete servers[serverName];
  doc.mcpServers = servers;
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(doc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, removed: true };
}

function resolveAlmaSnapshotPath(cfg) {
  if (cfg?.almaSettingsSnapshotPath) return cfg.almaSettingsSnapshotPath;
  if (cfg?.dataDir) return path.join(cfg.dataDir, "alma-settings-snapshot.json");
  return null;
}

async function configureAlmaAutoRetrieve(
  almaCfg,
  { fetchImpl = fetch, snapshotPath = null, dryRun = false } = {},
) {
  const baseUrl = String(almaCfg.apiUrl || "http://127.0.0.1:23001").replace(/\/+$/, "");
  const settingsUrl = `${baseUrl}/api/settings`;
  try {
    const res = await fetchImpl(settingsUrl, { method: "GET", signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { skipped: true, ...(dryRun ? { dryRun: true } : {}), reason: `HTTP ${res.status}` };
    const current = await res.json();
    const prevMem = current?.memory && typeof current.memory === "object" ? current.memory : {};
    const desired = {
      ...prevMem,
      enabled: true,
      source: "mcp",
      mcpServer: almaCfg.mcpServerName || "agent-memory",
      autoRetrieve: Boolean(almaCfg.autoRetrieve ?? true),
      autoSummarize: false,
      maxRetrievedMemories: Math.max(1, Math.min(20, Number(almaCfg.maxRetrievedMemories) || 5)),
    };
    if (
      prevMem.enabled === desired.enabled &&
      prevMem.source === desired.source &&
      prevMem.mcpServer === desired.mcpServer &&
      prevMem.autoRetrieve === desired.autoRetrieve &&
      prevMem.autoSummarize === desired.autoSummarize &&
      prevMem.maxRetrievedMemories === desired.maxRetrievedMemories
    ) {
      return { skipped: false, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
    }
    if (dryRun) {
      return {
        skipped: false,
        changed: true,
        dryRun: true,
        action: "update",
        url: settingsUrl,
        desired,
        ...(snapshotPath ? { snapshotPath, wouldSaveSnapshot: !fs.existsSync(snapshotPath) } : {}),
      };
    }
    let snapshotSaved = false;
    if (snapshotPath && !fs.existsSync(snapshotPath)) {
      const snapshot = {
        savedAt: new Date().toISOString(),
        apiUrl: baseUrl,
        hadMemory: Object.prototype.hasOwnProperty.call(current ?? {}, "memory"),
        memory: current?.memory ?? null,
      };
      atomicWriteText(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      });
      snapshotSaved = true;
    }
    const put = await fetchImpl(settingsUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...current, memory: desired }),
      signal: AbortSignal.timeout(2500),
    });
    if (!put.ok) return { skipped: true, reason: `PUT HTTP ${put.status}` };
    return {
      skipped: false,
      changed: true,
      ...(snapshotPath ? { snapshotPath, snapshotSaved } : {}),
    };
  } catch (err) {
    return {
      skipped: true,
      ...(dryRun ? { dryRun: true } : {}),
      reason: `Alma offline (${err?.message || err})`,
    };
  }
}

async function restoreAlmaSettingsSnapshot(
  almaCfg,
  { fetchImpl = fetch, snapshotPath = null, dryRun = false } = {},
) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    return {
      skipped: true,
      ...(dryRun ? { dryRun: true } : {}),
      reason: "no saved Alma settings snapshot",
    };
  }
  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      path: snapshotPath,
      changed: false,
      error: `Failed to parse Alma settings snapshot at ${snapshotPath}: ${reason}`,
    };
  }
  const baseUrl = String(almaCfg.apiUrl || snapshot.apiUrl || "http://127.0.0.1:23001").replace(/\/+$/, "");
  const settingsUrl = `${baseUrl}/api/settings`;
  try {
    const res = await fetchImpl(settingsUrl, { method: "GET", signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { skipped: true, ...(dryRun ? { dryRun: true } : {}), reason: `HTTP ${res.status}` };
    const current = await res.json();
    if (dryRun) {
      return {
        skipped: false,
        changed: true,
        dryRun: true,
        action: "restore",
        url: settingsUrl,
        snapshotPath,
      };
    }
    const restored = { ...(current && typeof current === "object" ? current : {}) };
    if (snapshot.hadMemory === false) {
      delete restored.memory;
    } else {
      restored.memory = snapshot.memory;
    }
    const put = await fetchImpl(settingsUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(restored),
      signal: AbortSignal.timeout(2500),
    });
    if (!put.ok) return { skipped: true, reason: `PUT HTTP ${put.status}` };
    fs.unlinkSync(snapshotPath);
    return { skipped: false, changed: true, restored: true, snapshotPath };
  } catch (err) {
    return {
      skipped: true,
      ...(dryRun ? { dryRun: true } : {}),
      reason: `Alma offline (${err?.message || err})`,
    };
  }
}

const PI_EXTENSION_TIMEOUT_HEADROOM_MS = 2500;
const DEFAULT_RECOMMENDER_TIMEOUT_MS = 4500;

export function derivePiExtensionTimeoutMs(cfg) {
  const raw = Number(cfg?.recommender?.timeoutMs);
  const recommenderTimeoutMs =
    Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_RECOMMENDER_TIMEOUT_MS;
  return recommenderTimeoutMs + PI_EXTENSION_TIMEOUT_HEADROOM_MS;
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
  } = {},
) {
  const out = dryRun ? { dryRun: true } : {};
  const mcpEntry = { command: mcpCommand, args: [] };
  const snapshotPath = resolveAlmaSnapshotPath(cfg);

  if (isEnabled(cfg.targets?.alma, false)) {
    const mcpPath = path.join(cfg.targets.alma.dir, "mcp.json");
    const check = shouldSkipMissingTarget("alma", cfg.targets.alma, { force });
    if (check.skip) {
      out.almaMcp = {
        path: mcpPath,
        changed: false,
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
      out.almaSettings = {
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
    } else {
      const serverName = cfg.targets.alma.mcpServerName || "agent-memory";
      const removeKeys = removeLegacyAlmaMemory ? ["alma-memory"] : [];
      out.almaMcp = runTargetStep(mcpPath, () => upsertMcpJson(mcpPath, serverName, mcpEntry, { removeKeys, dryRun }));
      out.almaSettings = await configureAlmaAutoRetrieve(cfg.targets.alma, { fetchImpl, snapshotPath, dryRun });
    }
  }

  if (isEnabled(cfg.targets?.antigravity, false)) {
    const mcpPath = cfg.targets.antigravity.mcpConfigPath;
    const check = shouldSkipMissingTarget("antigravity", cfg.targets.antigravity, { force });
    if (check.skip) {
      out.antigravityMcp = {
        path: mcpPath,
        changed: false,
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
    } else {
      const serverName = cfg.targets.antigravity.mcpServerName || "agent-memory";
      out.antigravityMcp = runTargetStep(mcpPath, () => upsertMcpJson(mcpPath, serverName, mcpEntry, { dryRun }));
    }
  }

  if (isEnabled(cfg.targets?.pi, false) && piExtensionSrc && fs.existsSync(piExtensionSrc)) {
    const extDest = path.join(cfg.targets.pi.dir, "extensions", "agent-memory.ts");
    const check = shouldSkipMissingTarget("pi", cfg.targets.pi, { force });
    if (check.skip) {
      out.piExtension = {
        path: extDest,
        changed: false,
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
    } else {
      const piTimeoutMs = derivePiExtensionTimeoutMs(cfg);
      out.piExtension = runTargetStep(extDest, () => {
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
  }

  return out;
}

export async function uninstallTargetIntegrations(cfg, { fetchImpl = fetch, dryRun = false } = {}) {
  const out = {
    ...(dryRun ? { dryRun: true } : {}),
    markers: {},
  };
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

  if (isEnabled(cfg.targets?.alma, false)) {
    const mcpPath = path.join(cfg.targets.alma.dir, "mcp.json");
    const serverName = cfg.targets.alma.mcpServerName || "agent-memory";
    out.almaMcp = runTargetStep(mcpPath, () => removeMcpJsonEntry(mcpPath, serverName, { dryRun }));
    out.almaSettings = await restoreAlmaSettingsSnapshot(cfg.targets.alma, { fetchImpl, snapshotPath, dryRun });
  }

  if (isEnabled(cfg.targets?.antigravity, false)) {
    const mcpPath = cfg.targets.antigravity.mcpConfigPath;
    const serverName = cfg.targets.antigravity.mcpServerName || "agent-memory";
    out.antigravityMcp = runTargetStep(mcpPath, () => removeMcpJsonEntry(mcpPath, serverName, { dryRun }));
  }

  if (isEnabled(cfg.targets?.pi, false)) {
    const extDest = path.join(cfg.targets.pi.dir, "extensions", "agent-memory.ts");
    out.piExtension = runTargetStep(extDest, () => {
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

  return out;
}
