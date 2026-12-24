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

import { isEnabled } from "./config.mjs";
import { readCurrentMemory } from "./dreaming.mjs";
import { readExplicitMemoriesMarkdown } from "./explicit.mjs";
import { readRecentConversations } from "./recent.mjs";
import { atomicWriteText, upsertMarkerBlock } from "./utils.mjs";

const USAGE_NOTE =
  "> 跨 Agent 统一记忆（自动合成）：仅在与当前任务直接相关时自然融入，勿生硬提及“记忆中写着”；若与用户当下说法冲突，以当前表述为准。`Recent Conversations` 仅含近期用户原话且长消息以 `…` 截断，切勿替截断处补全或猜测精确数字/细节；需要完整原文、命令或报错时，请调用 L2 工具（`memory_search` / `memory_turns` / `memory_sql`）。";

export function buildSharedMemoryBlock(cfg) {
  const explicitMd = isEnabled(cfg.explicitMemories, true) ? readExplicitMemoriesMarkdown(cfg) : "";
  const { memoryMd, indexMd } = readCurrentMemory(cfg);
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

function syncMarkerFile(filePath, innerBody) {
  const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const next = upsertMarkerBlock(prev, innerBody);
  if (next === prev) return { path: filePath, changed: false };
  const mode = existingFileMode(filePath);
  atomicWriteText(filePath, next, mode !== undefined ? { mode } : undefined);
  return { path: filePath, changed: true };
}

export function injectTargets(cfg, { clearIfEmpty = false } = {}) {
  const shared = buildSharedMemoryBlock(cfg);
  const results = {};

  if (!shared) {
    if (!clearIfEmpty) {
      return { skipped: true, reason: "no explicit memories, MEMORY.md, RECENT.md, or INDEX.md yet", results };
    }
    if (isEnabled(cfg.targets?.alma, false)) {
      const target = cfg.targets.alma.memoryFile;
      if (fs.existsSync(target)) {
        const prev = fs.readFileSync(target, "utf8");
        if (prev !== "") {
          atomicWriteText(target, "");
          results.alma = { path: target, changed: true };
        } else {
          results.alma = { path: target, changed: false };
        }
      }
    }
    if (isEnabled(cfg.targets?.pi, false) && fs.existsSync(cfg.targets.pi.agentsFile)) {
      results.pi = syncMarkerFile(cfg.targets.pi.agentsFile, "");
    }
    if (isEnabled(cfg.targets?.antigravity, false) && fs.existsSync(cfg.targets.antigravity.geminiFile)) {
      results.antigravity = syncMarkerFile(cfg.targets.antigravity.geminiFile, "");
    }
    return { skipped: false, cleared: true, results };
  }

  if (isEnabled(cfg.targets?.alma, false)) {
    const target = cfg.targets.alma.memoryFile;
    const prev = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    const next = `${shared}\n`;
    if (prev !== next) {
      atomicWriteText(target, next);
      results.alma = { path: target, changed: true };
    } else {
      results.alma = { path: target, changed: false };
    }
  }

  if (isEnabled(cfg.targets?.pi, false)) {
    results.pi = syncMarkerFile(cfg.targets.pi.agentsFile, shared);
  }

  if (isEnabled(cfg.targets?.antigravity, false)) {
    results.antigravity = syncMarkerFile(cfg.targets.antigravity.geminiFile, shared);
  }

  return { skipped: false, results };
}

function upsertMcpJson(jsonPath, serverName, entry, { removeKeys = [] } = {}) {
  let doc = { mcpServers: {} };
  if (fs.existsSync(jsonPath)) {
    const raw = fs.readFileSync(jsonPath, "utf8").trim();
    if (raw) {
      doc = JSON.parse(raw);
    }
  }
  const servers =
    doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {};
  let removedAny = false;
  for (const key of removeKeys) {
    if (key !== serverName && Object.prototype.hasOwnProperty.call(servers, key)) {
      delete servers[key];
      removedAny = true;
    }
  }
  const prev = servers[serverName];
  if (!removedAny && JSON.stringify(prev) === JSON.stringify(entry)) {
    return { path: jsonPath, changed: false };
  }
  servers[serverName] = entry;
  doc.mcpServers = servers;
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(doc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true };
}

async function configureAlmaAutoRetrieve(almaCfg, { fetchImpl = fetch } = {}) {
  const baseUrl = String(almaCfg.apiUrl || "http://127.0.0.1:23001").replace(/\/+$/, "");
  const settingsUrl = `${baseUrl}/api/settings`;
  try {
    const res = await fetchImpl(settingsUrl, { method: "GET", signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { skipped: true, reason: `HTTP ${res.status}` };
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
      return { skipped: false, changed: false };
    }
    const put = await fetchImpl(settingsUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...current, memory: desired }),
      signal: AbortSignal.timeout(2500),
    });
    if (!put.ok) return { skipped: true, reason: `PUT HTTP ${put.status}` };
    return { skipped: false, changed: true };
  } catch (err) {
    return { skipped: true, reason: `Alma offline (${err?.message || err})` };
  }
}

export async function installTargetIntegrations(
  cfg,
  {
    mcpCommand = "agent-memory-mcp",
    cliCommand = "agent-memory",
    piExtensionSrc = null,
    fetchImpl = fetch,
  } = {},
) {
  const out = {};
  const mcpEntry = { command: mcpCommand, args: [] };

  if (isEnabled(cfg.targets?.alma, false)) {
    const mcpPath = path.join(cfg.targets.alma.dir, "mcp.json");
    const serverName = cfg.targets.alma.mcpServerName || "agent-memory";
    out.almaMcp = upsertMcpJson(mcpPath, serverName, mcpEntry, { removeKeys: ["alma-memory"] });
    out.almaSettings = await configureAlmaAutoRetrieve(cfg.targets.alma, { fetchImpl });
  }

  if (isEnabled(cfg.targets?.antigravity, false)) {
    const serverName = cfg.targets.antigravity.mcpServerName || "agent-memory";
    out.antigravityMcp = upsertMcpJson(cfg.targets.antigravity.mcpConfigPath, serverName, mcpEntry);
  }

  if (isEnabled(cfg.targets?.pi, false) && piExtensionSrc && fs.existsSync(piExtensionSrc)) {
    const extDest = path.join(cfg.targets.pi.dir, "extensions", "agent-memory.ts");
    const raw = fs
      .readFileSync(piExtensionSrc, "utf8")
      .replaceAll("__AGENT_MEMORY_CLI__", () => cliCommand)
      .replaceAll("__AGENT_MEMORY_MCP__", () => mcpCommand);
    const prev = fs.existsSync(extDest) ? fs.readFileSync(extDest, "utf8") : null;
    if (prev !== raw) {
      const mode = existingFileMode(extDest);
      atomicWriteText(extDest, raw, mode !== undefined ? { mode } : undefined);
      out.piExtension = { path: extDest, changed: true };
    } else {
      out.piExtension = { path: extDest, changed: false };
    }
  }

  return out;
}
