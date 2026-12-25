/**
 * Alma settings API synchronization and snapshot backup/restore.
 */

import fs from "node:fs";
import path from "node:path";

import { atomicWriteText } from "../utils.mjs";
import { DEFAULT_MCP_SERVER_NAME } from "./registry.mjs";

const ALMA_API_TIMEOUT_MS = 2500;
const DEFAULT_ALMA_API_URL = "http://127.0.0.1:23001";

export function resolveAlmaSnapshotPath(cfg) {
  if (cfg?.almaSettingsSnapshotPath) return cfg.almaSettingsSnapshotPath;
  if (cfg?.dataDir) return path.join(cfg.dataDir, "alma-settings-snapshot.json");
  return null;
}

function resolveAlmaSettingsUrl(apiUrl) {
  const baseUrl = String(apiUrl || DEFAULT_ALMA_API_URL).replace(/\/+$/, "");
  return { baseUrl, settingsUrl: `${baseUrl}/api/settings` };
}

async function withAlmaSettingsApi(apiUrl, { fetchImpl = fetch, dryRun = false }, fn) {
  const { baseUrl, settingsUrl } = resolveAlmaSettingsUrl(apiUrl);
  try {
    const res = await fetchImpl(settingsUrl, {
      method: "GET",
      signal: AbortSignal.timeout(ALMA_API_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { skipped: true, ...(dryRun ? { dryRun: true } : {}), reason: `HTTP ${res.status}` };
    }
    const current = await res.json();
    const putSettings = async (body) => {
      const put = await fetchImpl(settingsUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ALMA_API_TIMEOUT_MS),
      });
      if (!put.ok) return { ok: false, skipped: true, reason: `PUT HTTP ${put.status}` };
      return { ok: true };
    };
    return await fn({ baseUrl, settingsUrl, current, putSettings });
  } catch (err) {
    return {
      skipped: true,
      ...(dryRun ? { dryRun: true } : {}),
      reason: `Alma offline (${err?.message || err})`,
    };
  }
}

function buildDesiredAlmaMemory(almaCfg, prevMem) {
  return {
    ...prevMem,
    enabled: true,
    source: "mcp",
    mcpServer: almaCfg.mcpServerName || DEFAULT_MCP_SERVER_NAME,
    autoRetrieve: Boolean(almaCfg.autoRetrieve ?? true),
    autoSummarize: false,
    maxRetrievedMemories: Math.max(1, Math.min(20, Number(almaCfg.maxRetrievedMemories) || 5)),
  };
}

function isAlmaMemorySynced(prevMem, desired) {
  return (
    prevMem.enabled === desired.enabled &&
    prevMem.source === desired.source &&
    prevMem.mcpServer === desired.mcpServer &&
    prevMem.autoRetrieve === desired.autoRetrieve &&
    prevMem.autoSummarize === desired.autoSummarize &&
    prevMem.maxRetrievedMemories === desired.maxRetrievedMemories
  );
}

export async function configureAlmaAutoRetrieve(
  almaCfg,
  { fetchImpl = fetch, snapshotPath = null, dryRun = false } = {},
) {
  return withAlmaSettingsApi(almaCfg.apiUrl, { fetchImpl, dryRun }, async ({ baseUrl, settingsUrl, current, putSettings }) => {
    const prevMem = current?.memory && typeof current.memory === "object" ? current.memory : {};
    const desired = buildDesiredAlmaMemory(almaCfg, prevMem);
    if (isAlmaMemorySynced(prevMem, desired)) {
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
      atomicWriteText(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
      snapshotSaved = true;
    }
    const putResult = await putSettings({ ...current, memory: desired });
    if (!putResult.ok) return { skipped: true, reason: putResult.reason };
    return { skipped: false, changed: true, ...(snapshotPath ? { snapshotPath, snapshotSaved } : {}) };
  });
}

export async function restoreAlmaSettingsSnapshot(
  almaCfg,
  { fetchImpl = fetch, snapshotPath = null, dryRun = false } = {},
) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    return { skipped: true, ...(dryRun ? { dryRun: true } : {}), reason: "no saved Alma settings snapshot" };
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
  return withAlmaSettingsApi(
    almaCfg.apiUrl || snapshot.apiUrl,
    { fetchImpl, dryRun },
    async ({ settingsUrl, current, putSettings }) => {
      if (dryRun) {
        return { skipped: false, changed: true, dryRun: true, action: "restore", url: settingsUrl, snapshotPath };
      }
      const restored = { ...(current && typeof current === "object" ? current : {}) };
      if (snapshot.hadMemory === false) delete restored.memory;
      else restored.memory = snapshot.memory;
      const putResult = await putSettings(restored);
      if (!putResult.ok) return { skipped: true, reason: putResult.reason };
      fs.unlinkSync(snapshotPath);
      return { skipped: false, changed: true, restored: true, snapshotPath };
    },
  );
}
