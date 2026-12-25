/**
 * Shared memory block construction and marker-file synchronization.
 */

import fs from "node:fs";

import { isEnabled } from "../config.mjs";
import { readCurrentMemory } from "../dreaming.mjs";
import { readExplicitMemoriesMarkdown } from "../explicit.mjs";
import { getTargetMemoryTemplates } from "../i18n.mjs";
import { readRecentConversations } from "../recent.mjs";
import { atomicWriteText, existingFileMode, upsertMarkerBlock } from "../utils.mjs";
import { enabledMarkerTargets, runTargetStep, shouldSkipMissingTarget } from "./registry.mjs";

export function buildSharedMemoryBlock(cfg, { memoryOverride = null, language = cfg?.language } = {}) {
  const explicitMd = isEnabled(cfg.explicitMemories, true) ? readExplicitMemoriesMarkdown(cfg) : "";
  const { memoryMd, indexMd } = memoryOverride ?? readCurrentMemory(cfg);
  const recentMd = isEnabled(cfg.recentConversations) ? readRecentConversations(cfg) : "";
  if (!explicitMd && !memoryMd && !recentMd && !indexMd) return "";

  const t = getTargetMemoryTemplates(language);
  const parts = [t.title, t.usageNote];
  if (explicitMd) {
    parts.push(`${t.explicitHeading}\n\n${explicitMd}`);
  }
  if (memoryMd) parts.push(memoryMd);
  if (recentMd) {
    parts.push(`${t.recentHeading}\n\n${recentMd}`);
  }
  if (indexMd) parts.push(`${t.indexHeading}\n\n${indexMd}`);
  return parts.join("\n\n");
}

export function syncMarkerFile(filePath, innerBody, { dryRun = false } = {}) {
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
