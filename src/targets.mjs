/**
 * Target synchronization:
 *   1. Injects shared L0 (MEMORY.md) + L0.5 (RECENT.md) + L1 (INDEX.md) into Alma,
 *      Pi, Antigravity, and (when enabled) Claude Code, Codex CLI, and Cursor using
 *      safe marker blocks that never disturb Magpie, `.mdc` frontmatter, or user rules.
 *   2. Registers the unified `agent-memory` MCP server in Alma, Antigravity,
 *      Claude Code, Codex CLI, and Cursor.
 *   3. Installs the Pi side-model Recommender extension.
 */

import fs from "node:fs";
import path from "node:path";

import { getTargetMode, isEnabled } from "./config.mjs";
import { readCurrentMemory } from "./dreaming.mjs";
import { readExplicitMemoriesWithMeta } from "./explicit.mjs";
import { formatMarkdownTruncationFooter, getTargetMemoryTemplates } from "./i18n.mjs";
import { readRecentConversations } from "./recent.mjs";
import {
  dirExists,
  formatTargetReadinessLabel,
  inspectTarget,
  inspectTargets,
  isTargetConfigDirDetected,
  KNOWN_TARGETS,
} from "./target-readiness.mjs";
import { renderStandalonePromptFilter } from "./text-search.mjs";
import {
  atomicWriteText,
  inspectMarkerBlock,
  MARKER_BEGIN,
  MARKER_END,
  upsertMarkerBlock,
} from "./utils.mjs";

export {
  formatTargetReadinessLabel,
  inspectTarget,
  inspectTargets,
  isTargetConfigDirDetected,
  KNOWN_TARGETS,
};

export const DEFAULT_TARGET_PROFILES = Object.freeze({
  alma: "full",
  pi: "compact",
  antigravity: "compact",
  claude: "compact",
  codex: "compact",
  cursor: "compact",
});

export const DEFAULT_TARGET_MAX_BYTES = Object.freeze({
  alma: 12_288,
  pi: 10_240,
  antigravity: 10_240,
  claude: 10_240,
  codex: 10_240,
  cursor: 10_240,
});

// Known host-level hard truncation limits (UTF-8 bytes for the full target file).
export const TARGET_HOST_SAFETY_BYTES = Object.freeze({
  antigravity: 23_500,
});

const MARKER_WRAPPER_OVERHEAD_BYTES = Buffer.byteLength(`${MARKER_BEGIN}\n\n${MARKER_END}`, "utf8");

export function resolveTargetProfile(targetName, targetCfg = null) {
  const raw = typeof targetCfg?.profile === "string" ? targetCfg.profile.trim().toLowerCase() : "";
  if (raw === "full" || raw === "compact") return raw;
  return DEFAULT_TARGET_PROFILES[targetName] ?? "compact";
}

export function resolveTargetMaxBytes(targetName, targetCfg = null) {
  if (targetCfg && Object.hasOwn(targetCfg, "maxBytes")) {
    const val = targetCfg.maxBytes;
    if (val === null || val === undefined || val === false) return null;
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return Math.floor(num);
    return null;
  }
  return DEFAULT_TARGET_MAX_BYTES[targetName] ?? null;
}

function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8");
}

/**
 * Lightweight CJK-aware token estimate for observability.
 * ASCII/Latin averages ~4 chars/token; CJK/non-ASCII averages ~1.5 chars/token.
 */
export function estimateTokens(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

function sliceToUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  let out = "";
  let used = 0;
  for (const ch of String(text ?? "")) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

function truncateSectionBodyByBytes(body, maxBodyBytes, { language, kind }) {
  const src = String(body ?? "").trim();
  if (!src) return { text: "", truncated: false };
  if (utf8Bytes(src) <= maxBodyBytes) return { text: src, truncated: false };
  if (maxBodyBytes <= 0) return { text: "", truncated: true };

  const footer = formatMarkdownTruncationFooter(language, kind);
  const footerBytes = utf8Bytes(footer);
  const lines = src.split("\n");
  const kept = [];
  let used = 0;

  for (const line of lines) {
    const addBytes = (kept.length > 0 ? 1 : 0) + utf8Bytes(line);
    if (used + addBytes > maxBodyBytes) break;
    kept.push(line);
    used += addBytes;
  }

  while (kept.length > 0 && used + 1 + footerBytes > maxBodyBytes) {
    const removed = kept.pop();
    used -= utf8Bytes(removed) + (kept.length > 0 ? 1 : 0);
  }
  // Avoid leaving an orphaned trailing markdown heading with no body items underneath.
  while (kept.length > 1 && /^#{1,6}\s/.test(kept[kept.length - 1].trim())) {
    const removed = kept.pop();
    used -= utf8Bytes(removed) + (kept.length > 0 ? 1 : 0);
  }

  if (kept.length > 0) {
    if (used + 1 + footerBytes <= maxBodyBytes) {
      kept.push(footer);
    }
    return { text: kept.join("\n").trimEnd(), truncated: true };
  }

  // Single-line fallback when the very first line exceeds maxBodyBytes.
  if (maxBodyBytes > footerBytes + 17) {
    const sliced = sliceToUtf8Bytes(src, maxBodyBytes - footerBytes - 1).trimEnd();
    if (sliced) {
      return { text: `${sliced}\n${footer}`, truncated: true };
    }
  }
  if (maxBodyBytes >= footerBytes) {
    return { text: footer, truncated: true };
  }
  return { text: "", truncated: true };
}

function joinSections(sections) {
  const parts = [sections.header];
  if (sections.explicit) parts.push(`${sections.explicitHeading}\n\n${sections.explicit}`);
  if (sections.l0) parts.push(sections.l0);
  if (sections.l1) parts.push(`${sections.indexHeading}\n\n${sections.l1}`);
  if (sections.recent) parts.push(`${sections.recentHeading}\n\n${sections.recent}`);
  return parts.filter(Boolean).join("\n\n");
}

function fitSectionsToMaxBytes(sections, maxBytes, { language }) {
  const limit = Number(maxBytes);
  const innerLimit =
    Number.isFinite(limit) && limit > 0
      ? Math.max(0, Math.floor(limit) - MARKER_WRAPPER_OVERHEAD_BYTES)
      : null;

  let trimmedSections = [];
  let droppedSections = [];
  const next = { ...sections };
  let rendered = joinSections(next);
  if (innerLimit === null || utf8Bytes(rendered) <= innerLimit) {
    return {
      text: rendered,
      trimmed: false,
      trimmedSections,
      droppedSections,
      bytes: utf8Bytes(rendered),
      wrappedBytes: rendered ? utf8Bytes(rendered) + MARKER_WRAPPER_OVERHEAD_BYTES : 0,
    };
  }

  // Priority trimming order (lowest priority trimmed/dropped first):
  //   recent -> l0 (MEMORY.md) -> l1 (INDEX.md) -> explicit (last resort).
  const trimPlan = [
    { key: "recent", headingKey: "recentHeading", label: "recent", kind: "recent" },
    { key: "l0", headingKey: null, label: "l0", kind: "budget" },
    { key: "l1", headingKey: "indexHeading", label: "l1", kind: "index" },
    { key: "explicit", headingKey: "explicitHeading", label: "explicit", kind: "budget" },
  ];

  for (const step of trimPlan) {
    if (utf8Bytes(rendered) <= innerLimit) break;
    if (!next[step.key]) continue;

    const currentBody = next[step.key];
    next[step.key] = "";
    const baseWithout = joinSections(next);
    const baseBytes = utf8Bytes(baseWithout);
    const headingOverhead = step.headingKey ? utf8Bytes(next[step.headingKey]) + 2 : 0;
    const sepOverhead = baseWithout ? 2 : 0;
    const availableForBody = innerLimit - baseBytes - sepOverhead - headingOverhead;

    if (availableForBody <= 0) {
      droppedSections.push(step.label);
      rendered = baseWithout;
      continue;
    }

    const fit = truncateSectionBodyByBytes(currentBody, availableForBody, {
      language,
      kind: step.kind,
    });
    if (!fit.text) {
      droppedSections.push(step.label);
      rendered = baseWithout;
      continue;
    }

    next[step.key] = fit.text;
    if (fit.truncated) {
      trimmedSections.push(step.label);
    }
    rendered = joinSections(next);
  }

  if (utf8Bytes(rendered) > innerLimit) {
    rendered = sliceToUtf8Bytes(rendered, innerLimit).trimEnd();
    if (!trimmedSections.includes("header")) trimmedSections.push("header");
  }

  return {
    text: rendered,
    trimmed: trimmedSections.length > 0 || droppedSections.length > 0,
    trimmedSections,
    droppedSections,
    bytes: utf8Bytes(rendered),
    wrappedBytes: rendered ? utf8Bytes(rendered) + MARKER_WRAPPER_OVERHEAD_BYTES : 0,
  };
}

export function buildSharedMemoryBlockWithMeta(
  cfg,
  {
    profile = "full",
    maxBytes = null,
    memoryOverride = null,
    explicitMetaOverride = null,
    recentOverride = null,
    language = cfg?.language,
  } = {},
) {
  const resolvedProfile = String(profile ?? "full").toLowerCase() === "compact" ? "compact" : "full";
  const explicitMeta = isEnabled(cfg.explicitMemories, true)
    ? (explicitMetaOverride ?? readExplicitMemoriesWithMeta(cfg))
    : { enabled: false, markdown: "", totalCount: 0, shownCount: 0, omittedCount: 0, truncated: false };
  const explicitMd = explicitMeta.markdown || "";
  const { memoryMd, indexMd } = memoryOverride ?? readCurrentMemory(cfg);
  const recentMd =
    resolvedProfile === "full" && isEnabled(cfg.recentConversations)
      ? (recentOverride ?? readRecentConversations(cfg))
      : "";

  if (!explicitMd && !memoryMd && !recentMd && !indexMd) {
    return {
      text: "",
      profile: resolvedProfile,
      maxBytes: maxBytes ?? null,
      bytes: 0,
      wrappedBytes: 0,
      chars: 0,
      estimatedTokens: 0,
      trimmed: false,
      trimmedSections: [],
      droppedSections: [],
      explicitMeta,
    };
  }

  const t = getTargetMemoryTemplates(language);
  const usageNote = resolvedProfile === "compact" ? t.compactUsageNote : t.usageNote;
  const header = `${t.title}\n\n${usageNote}`;

  // Display order: Header -> Pinned Explicit -> L0 -> L1 Index -> Recent Conversations (full only).
  // L1 Index intentionally precedes Recent Conversations so high-value pointers survive tail truncation.
  const fitted = fitSectionsToMaxBytes(
    {
      header,
      explicitHeading: t.explicitHeading,
      explicit: explicitMd,
      l0: memoryMd,
      indexHeading: t.indexHeading,
      l1: indexMd,
      recentHeading: t.recentHeading,
      recent: recentMd,
    },
    maxBytes,
    { language },
  );

  return {
    text: fitted.text,
    profile: resolvedProfile,
    maxBytes: maxBytes ?? null,
    bytes: fitted.bytes,
    wrappedBytes: fitted.wrappedBytes,
    chars: fitted.text.length,
    estimatedTokens: estimateTokens(fitted.text),
    trimmed: fitted.trimmed,
    trimmedSections: fitted.trimmedSections,
    droppedSections: fitted.droppedSections,
    explicitMeta,
  };
}

export function buildSharedMemoryBlock(cfg, options = {}) {
  return buildSharedMemoryBlockWithMeta(cfg, options).text;
}

function existingFileMode(filePath) {
  if (process.platform === "win32" || !fs.existsSync(filePath)) return undefined;
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return undefined;
  }
}

const DEFAULT_CURSOR_MDC_FRONTMATTER = [
  "---",
  "description: Shared long-term memory and recent context from agent-memory",
  "alwaysApply: true",
  "---",
].join("\n");

function syncMarkerFile(filePath, innerBody, { dryRun = false } = {}) {
  const exists = fs.existsSync(filePath);
  const prev = exists ? fs.readFileSync(filePath, "utf8") : "";
  const seed =
    !prev.trim() && innerBody && filePath.endsWith(".mdc")
      ? `${DEFAULT_CURSOR_MDC_FRONTMATTER}\n`
      : prev;
  const next = upsertMarkerBlock(seed, innerBody);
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

function buildSkippedTargetResult(filePath, reason, { dryRun = false } = {}) {
  return {
    path: filePath,
    changed: false,
    skipped: true,
    reason,
    ...(dryRun ? { dryRun: true } : {}),
  };
}

const KNOWN_TARGET_SET = new Set(KNOWN_TARGETS);

export function normalizeTargetSelection(rawTargets) {
  if (rawTargets === null || rawTargets === undefined) return null;
  const rawList = Array.isArray(rawTargets) ? rawTargets : [rawTargets];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    for (const part of String(item ?? "").split(",")) {
      const name = part.trim().toLowerCase();
      if (!name) continue;
      if (!KNOWN_TARGET_SET.has(name)) {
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
  if (name === "claude" && targetCfg.claudeFile) return path.dirname(targetCfg.claudeFile);
  if (name === "codex") {
    if (targetCfg.agentsFile) return path.dirname(targetCfg.agentsFile);
    if (targetCfg.configPath) return path.dirname(targetCfg.configPath);
  }
  if (name === "cursor") {
    if (targetCfg.mcpConfigPath) return path.dirname(targetCfg.mcpConfigPath);
    if (targetCfg.rulesFile) {
      const parent = path.dirname(targetCfg.rulesFile);
      return path.basename(parent) === "rules" ? path.dirname(parent) : parent;
    }
  }
  return null;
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

function resolveMarkerFilePath(name, targetCfg) {
  if (!targetCfg || typeof targetCfg !== "object") return null;
  switch (name) {
    case "alma":
      return targetCfg.memoryFile || null;
    case "pi":
      return targetCfg.agentsFile || null;
    case "antigravity":
      return targetCfg.geminiFile || null;
    case "claude":
      return targetCfg.claudeFile || null;
    case "codex":
      return targetCfg.agentsFile || null;
    case "cursor":
      return targetCfg.rulesFile || null;
    default:
      return null;
  }
}

export function resolveTargetSet(cfg, { targets = null, detect = false, all = false } = {}) {
  const requested = normalizeTargetSelection(targets);
  if (all) {
    return {
      selected: new Set(KNOWN_TARGETS),
      explicitlySelected: true,
    };
  }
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

export function injectTargets(
  cfg,
  {
    clearIfEmpty = true,
    dryRun = false,
    memoryOverride = null,
    force = false,
    targets = null,
    detect = false,
  } = {},
) {
  const explicitMeta = isEnabled(cfg.explicitMemories, true)
    ? readExplicitMemoriesWithMeta(cfg)
    : { enabled: false, markdown: "", totalCount: 0, shownCount: 0, omittedCount: 0, truncated: false };
  const resolvedMemory = memoryOverride ?? readCurrentMemory(cfg);
  const hasAnyRecent = isEnabled(cfg.recentConversations) ? readRecentConversations(cfg) : "";
  const hasAnySource = Boolean(
    explicitMeta.markdown || resolvedMemory.memoryMd || resolvedMemory.indexMd || hasAnyRecent,
  );
  const warnings = [];
  if (explicitMeta.omittedCount > 0) {
    warnings.push(
      `Pinned explicit memories exceeded explicitMemories.maxTotalChars (${explicitMeta.maxTotalChars}); ${explicitMeta.omittedCount} entr${explicitMeta.omittedCount === 1 ? "y was" : "ies were"} omitted.`,
    );
  }

  const results = {};
  const { selected, explicitlySelected } = resolveTargetSet(cfg, { targets, detect });
  const runnableTargets = [];

  for (const name of KNOWN_TARGETS) {
    if (!selected.has(name)) continue;
    const targetCfg = cfg.targets?.[name];
    if (!targetCfg) {
      if (explicitlySelected) {
        results[name] = buildSkippedTargetResult(null, "target is not configured", { dryRun });
      }
      continue;
    }
    const targetPath = resolveMarkerFilePath(name, targetCfg);
    if (!targetPath) {
      if (explicitlySelected) {
        results[name] = buildSkippedTargetResult(null, "target has no configured marker file", { dryRun });
      }
      continue;
    }
    if (targetCfg.injectPrompt === false) {
      if (explicitlySelected) {
        results[name] = buildSkippedTargetResult(
          targetPath,
          "prompt injection disabled (injectPrompt: false)",
          { dryRun },
        );
      }
      continue;
    }
    runnableTargets.push([name, targetPath, targetCfg]);
  }

  if (!hasAnySource) {
    if (!clearIfEmpty) {
      return {
        skipped: true,
        reason: "no explicit memories, MEMORY.md, RECENT.md, or INDEX.md yet",
        ...(dryRun ? { dryRun: true } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        results,
      };
    }
    for (const [name, targetPath] of runnableTargets) {
      if (fs.existsSync(targetPath)) {
        results[name] = runTargetStep(targetPath, () => syncMarkerFile(targetPath, "", { dryRun }));
      }
    }
    return {
      skipped: false,
      cleared: true,
      ...(dryRun ? { dryRun: true } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      results,
    };
  }

  for (const [name, targetPath, targetCfg] of runnableTargets) {
    if (!explicitlySelected) {
      const check = shouldSkipMissingTarget(name, targetCfg, { force });
      if (check.skip) {
        results[name] = buildSkippedTargetResult(targetPath, check.reason, { dryRun });
        continue;
      }
    }
    const profile = resolveTargetProfile(name, targetCfg);
    const maxBytes = resolveTargetMaxBytes(name, targetCfg);
    const built = buildSharedMemoryBlockWithMeta(cfg, {
      profile,
      maxBytes,
      memoryOverride: resolvedMemory,
      explicitMetaOverride: explicitMeta,
      recentOverride: profile === "full" ? hasAnyRecent : "",
    });
    if (built.trimmed) {
      const affected = [...built.trimmedSections, ...built.droppedSections].join(", ");
      warnings.push(
        `Target "${name}" [${profile}] trimmed (${affected}) to fit maxBytes=${maxBytes} (${built.wrappedBytes} B).`,
      );
    }
    const stepRes = runTargetStep(targetPath, () => syncMarkerFile(targetPath, built.text, { dryRun }));
    results[name] = {
      ...stepRes,
      profile,
      bytes: built.wrappedBytes,
      chars: built.chars,
      estimatedTokens: built.estimatedTokens,
      ...(maxBytes !== null ? { maxBytes } : {}),
      ...(built.trimmed
        ? {
            trimmed: true,
            trimmedSections: built.trimmedSections,
            droppedSections: built.droppedSections,
          }
        : {}),
    };
  }

  return {
    skipped: false,
    ...(dryRun ? { dryRun: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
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
    if (key !== serverName && Object.hasOwn(servers, key)) {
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
    !Object.hasOwn(doc.mcpServers, serverName)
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

function formatTomlKeySegment(segment) {
  const s = String(segment);
  return /^[A-Za-z0-9_-]+$/.test(s) ? s : JSON.stringify(s);
}

function formatTomlString(value) {
  return JSON.stringify(String(value ?? ""));
}

function formatTomlStringArray(values) {
  const arr = Array.isArray(values) ? values : [];
  return `[${arr.map((v) => formatTomlString(v)).join(", ")}]`;
}

function parseTomlDottedKey(raw) {
  const segments = [];
  let i = 0;
  const n = raw.length;
  const skipWs = () => {
    while (i < n && (raw[i] === " " || raw[i] === "\t")) i += 1;
  };
  skipWs();
  if (i >= n) return null;
  while (i < n) {
    skipWs();
    if (i >= n) return null;
    const ch = raw[i];
    if (ch === '"') {
      let val = "";
      i += 1;
      let closed = false;
      while (i < n) {
        if (raw[i] === "\\") {
          if (i + 1 >= n) return null;
          const esc = raw[i + 1];
          if (esc === '"' || esc === "\\") val += esc;
          else if (esc === "n") val += "\n";
          else if (esc === "r") val += "\r";
          else if (esc === "t") val += "\t";
          else if (esc === "b") val += "\b";
          else if (esc === "f") val += "\f";
          else val += esc;
          i += 2;
        } else if (raw[i] === '"') {
          i += 1;
          closed = true;
          break;
        } else {
          val += raw[i];
          i += 1;
        }
      }
      if (!closed) return null;
      segments.push(val);
    } else if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end === -1) return null;
      segments.push(raw.slice(i + 1, end));
      i = end + 1;
    } else {
      const start = i;
      while (i < n && /[A-Za-z0-9_-]/.test(raw[i])) i += 1;
      if (i === start) return null;
      segments.push(raw.slice(start, i));
    }
    skipWs();
    if (i < n) {
      if (raw[i] !== ".") return null;
      i += 1;
    }
  }
  return segments.length > 0 ? segments : null;
}

function parseTomlTableHeader(line) {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("[")) return null;
  const isArrayTable = trimmed.startsWith("[[");
  const openLen = isArrayTable ? 2 : 1;
  let inQuote = null;
  let escaped = false;
  let closeIdx = -1;
  for (let i = openLen; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inQuote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuote = null;
      }
    } else if (inQuote === "'") {
      if (ch === "'") inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "#") {
      break;
    } else if (ch === "]") {
      if (isArrayTable) {
        if (trimmed[i + 1] === "]") {
          closeIdx = i;
          break;
        }
      } else {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return null;
  const after = trimmed.slice(closeIdx + openLen).trim();
  if (after && !after.startsWith("#")) return null;
  const inner = trimmed.slice(openLen, closeIdx);
  const segments = parseTomlDottedKey(inner);
  if (!segments) return null;
  return { isArrayTable, segments };
}

function updateMultilineState(line, state) {
  let inMulti = state;
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (inMulti) {
      if (inMulti === '"""' && line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith(inMulti, i)) {
        i += 3;
        inMulti = null;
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
      while (i < n) {
        if (line[i] === "\\") {
          i += 2;
        } else if (line[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return inMulti;
}

function countBracketDelta(line) {
  let delta = 0;
  let inQuote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inQuote = null;
    } else if (inQuote === "'") {
      if (ch === "'") inQuote = null;
    } else if (ch === "#") {
      break;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "[") {
      delta += 1;
    } else if (ch === "]") {
      delta -= 1;
    }
  }
  return delta;
}

function findTomlSectionBounds(lines, serverName) {
  let inMulti = null;
  let bracketDepth = 0;
  let headerIdx = -1;
  let sectionEnd = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inMulti && bracketDepth === 0) {
      const header = parseTomlTableHeader(line);
      if (header) {
        if (headerIdx !== -1) {
          sectionEnd = i;
          break;
        }
        if (
          !header.isArrayTable &&
          header.segments.length === 2 &&
          header.segments[0] === "mcp_servers" &&
          header.segments[1] === serverName
        ) {
          headerIdx = i;
        }
      }
    }
    const nextMulti = updateMultilineState(line, inMulti);
    if (!inMulti && nextMulti === null) {
      bracketDepth = Math.max(0, bracketDepth + countBracketDelta(line));
    }
    inMulti = nextMulti;
  }

  return { headerIdx, sectionEnd };
}

function findTomlKeySpan(lines, startIdx, endIdx, keyName) {
  const keyRe = new RegExp(`^\\s*${keyName}\\s*=`);
  let inMulti = null;
  for (let i = startIdx; i < endIdx; i += 1) {
    const line = lines[i];
    if (!inMulti && keyRe.test(line)) {
      const eqIdx = line.indexOf("=");
      const rhs = line.slice(eqIdx + 1);
      let spanEnd = i;
      let multiAfter = updateMultilineState(rhs, null);
      let depth = countBracketDelta(rhs);
      while ((multiAfter !== null || depth > 0) && spanEnd + 1 < endIdx) {
        spanEnd += 1;
        const nextLine = lines[spanEnd];
        if (multiAfter !== null) {
          multiAfter = updateMultilineState(nextLine, multiAfter);
        } else {
          depth += countBracketDelta(nextLine);
        }
      }
      return { start: i, end: spanEnd };
    }
    inMulti = updateMultilineState(line, inMulti);
  }
  return null;
}

function splitTomlLines(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  if (text.endsWith("\n") && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return { eol, lines };
}

function isValidTomlTrailing(rest) {
  const trimmed = rest.trim();
  return !trimmed || trimmed.startsWith("#");
}

function decodeTomlBasicEscapes(raw, { multiline = false } = {}) {
  let out = "";
  let i = 0;
  const n = raw.length;
  while (i < n) {
    if (raw[i] !== "\\") {
      out += raw[i];
      i += 1;
      continue;
    }
    if (i + 1 >= n) return null;
    const esc = raw[i + 1];
    if (multiline && (esc === "\n" || esc === "\r" || esc === " " || esc === "\t")) {
      let j = i + 1;
      let sawNewline = false;
      while (j < n && (raw[j] === " " || raw[j] === "\t" || raw[j] === "\r" || raw[j] === "\n")) {
        if (raw[j] === "\n") sawNewline = true;
        j += 1;
      }
      if (sawNewline) {
        i = j;
        continue;
      }
    }
    if (esc === '"' || esc === "\\") {
      out += esc;
      i += 2;
    } else if (esc === "n") {
      out += "\n";
      i += 2;
    } else if (esc === "r") {
      out += "\r";
      i += 2;
    } else if (esc === "t") {
      out += "\t";
      i += 2;
    } else if (esc === "b") {
      out += "\b";
      i += 2;
    } else if (esc === "f") {
      out += "\f";
      i += 2;
    } else if (esc === "u" && /^[0-9A-Fa-f]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCodePoint(parseInt(raw.slice(i + 2, i + 6), 16));
      i += 6;
    } else if (esc === "U" && /^[0-9A-Fa-f]{8}$/.test(raw.slice(i + 2, i + 10))) {
      out += String.fromCodePoint(parseInt(raw.slice(i + 2, i + 10), 16));
      i += 10;
    } else {
      out += esc;
      i += 2;
    }
  }
  return out;
}

function parseTomlStringValue(rawRhs) {
  const s = String(rawRhs ?? "").trimStart();
  if (!s) return null;

  if (s.startsWith('"""')) {
    let i = 3;
    if (s[i] === "\r" && s[i + 1] === "\n") i += 2;
    else if (s[i] === "\n") i += 1;
    const start = i;
    while (i < s.length) {
      if (s[i] === "\\") {
        i += 2;
        continue;
      }
      if (s.startsWith('"""', i)) {
        const inner = s.slice(start, i);
        if (!isValidTomlTrailing(s.slice(i + 3))) return null;
        return decodeTomlBasicEscapes(inner, { multiline: true });
      }
      i += 1;
    }
    return null;
  }

  if (s.startsWith("'''")) {
    let i = 3;
    if (s[i] === "\r" && s[i + 1] === "\n") i += 2;
    else if (s[i] === "\n") i += 1;
    const end = s.indexOf("'''", i);
    if (end === -1) return null;
    if (!isValidTomlTrailing(s.slice(end + 3))) return null;
    return s.slice(i, end);
  }

  if (s.startsWith('"')) {
    let i = 1;
    while (i < s.length) {
      if (s[i] === "\\") {
        i += 2;
        continue;
      }
      if (s[i] === '"') {
        const inner = s.slice(1, i);
        if (!isValidTomlTrailing(s.slice(i + 1))) return null;
        return decodeTomlBasicEscapes(inner);
      }
      i += 1;
    }
    return null;
  }

  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    if (end === -1) return null;
    if (!isValidTomlTrailing(s.slice(end + 1))) return null;
    return s.slice(1, end);
  }

  return null;
}

/**
 * Strictly read-only inspection of a Codex `config.toml` string for a given
 * `[mcp_servers.<serverName>]` table and its `command` string value.
 */
export function inspectCodexMcpToml(rawText, serverName) {
  const rawLines = String(rawText ?? "").split(/\r?\n/);
  const { headerIdx, sectionEnd } = findTomlSectionBounds(rawLines, String(serverName));
  if (headerIdx === -1) {
    return { found: false, command: null };
  }
  const bodyLines = rawLines.slice(headerIdx + 1, sectionEnd);
  const cmdSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "command");
  if (!cmdSpan) {
    return { found: true, command: null };
  }
  const firstLine = bodyLines[cmdSpan.start];
  const eqIdx = firstLine.indexOf("=");
  const firstRhs = firstLine.slice(eqIdx + 1);
  const rhs =
    cmdSpan.start === cmdSpan.end
      ? firstRhs
      : [firstRhs, ...bodyLines.slice(cmdSpan.start + 1, cmdSpan.end + 1)].join("\n");
  const command = parseTomlStringValue(rhs);
  return { found: true, command };
}

export function upsertCodexMcpToml(tomlPath, serverName, entry, { dryRun = false } = {}) {
  const exists = fs.existsSync(tomlPath);
  const prev = exists ? fs.readFileSync(tomlPath, "utf8") : "";
  const { eol, lines: rawLines } = splitTomlLines(prev);
  const commandLine = `command = ${formatTomlString(entry.command)}`;
  const argsLine = `args = ${formatTomlStringArray(entry.args)}`;

  let next;
  if (!prev.trim()) {
    const header = `[mcp_servers.${formatTomlKeySegment(serverName)}]`;
    next = `${header}${eol}${commandLine}${eol}${argsLine}${eol}`;
  } else {
    const { headerIdx, sectionEnd } = findTomlSectionBounds(rawLines, serverName);
    if (headerIdx === -1) {
      const header = `[mcp_servers.${formatTomlKeySegment(serverName)}]`;
      const trimmedLines = [...rawLines];
      while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1].trim() === "") {
        trimmedLines.pop();
      }
      trimmedLines.push("", header, commandLine, argsLine);
      next = `${trimmedLines.join(eol)}${eol}`;
    } else {
      const bodyLines = rawLines.slice(headerIdx + 1, sectionEnd);
      const cmdSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "command");
      if (cmdSpan) {
        bodyLines.splice(cmdSpan.start, cmdSpan.end - cmdSpan.start + 1, commandLine);
      }
      const argsSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "args");
      if (argsSpan) {
        bodyLines.splice(argsSpan.start, argsSpan.end - argsSpan.start + 1, argsLine);
      }
      if (!cmdSpan && !argsSpan) {
        bodyLines.unshift(commandLine, argsLine);
      } else if (!cmdSpan) {
        const currentArgsSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "args");
        bodyLines.splice(currentArgsSpan ? currentArgsSpan.start : 0, 0, commandLine);
      } else if (!argsSpan) {
        const currentCmdSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "command");
        bodyLines.splice(currentCmdSpan ? currentCmdSpan.end + 1 : 0, 0, argsLine);
      }
      const rebuilt = [
        ...rawLines.slice(0, headerIdx + 1),
        ...bodyLines,
        ...rawLines.slice(sectionEnd),
      ];
      next = `${rebuilt.join(eol)}${eol}`;
    }
  }

  if (next === prev) {
    return { path: tomlPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return {
      path: tomlPath,
      changed: true,
      dryRun: true,
      action: exists ? "update" : "create",
      serverName,
    };
  }
  const mode = existingFileMode(tomlPath);
  atomicWriteText(tomlPath, next, mode !== undefined ? { mode } : undefined);
  return { path: tomlPath, changed: true };
}

export function removeCodexMcpToml(tomlPath, serverName, { dryRun = false } = {}) {
  if (!fs.existsSync(tomlPath)) {
    return { path: tomlPath, changed: false, ...(dryRun ? { dryRun: true, action: "absent" } : {}) };
  }
  const prev = fs.readFileSync(tomlPath, "utf8");
  const { eol, lines: rawLines } = splitTomlLines(prev);
  const { headerIdx, sectionEnd } = findTomlSectionBounds(rawLines, serverName);
  if (headerIdx === -1) {
    return { path: tomlPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return { path: tomlPath, changed: true, dryRun: true, action: "remove", serverName };
  }
  const before = rawLines.slice(0, headerIdx);
  const after = rawLines.slice(sectionEnd);
  while (before.length > 0 && before[before.length - 1].trim() === "") {
    before.pop();
  }
  while (after.length > 0 && after[0].trim() === "") {
    after.shift();
  }
  let next;
  if (before.length === 0 && after.length === 0) {
    next = "";
  } else if (before.length === 0) {
    next = `${after.join(eol)}${eol}`;
  } else if (after.length === 0) {
    next = `${before.join(eol)}${eol}`;
  } else {
    next = `${[...before, "", ...after].join(eol)}${eol}`;
  }
  const mode = existingFileMode(tomlPath);
  atomicWriteText(tomlPath, next, mode !== undefined ? { mode } : undefined);
  return { path: tomlPath, changed: true, removed: true };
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
        hadMemory: Object.hasOwn(current ?? {}, "memory"),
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
const PI_PROMPT_FILTER_PLACEHOLDER_RE =
  /\/\/ __AGENT_MEMORY_PROMPT_FILTER_BEGIN__[\s\S]*?\/\/ __AGENT_MEMORY_PROMPT_FILTER_END__/;

export function derivePiExtensionTimeoutMs(cfg) {
  const raw = Number(cfg?.recommender?.timeoutMs);
  const recommenderTimeoutMs =
    Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_RECOMMENDER_TIMEOUT_MS;
  return recommenderTimeoutMs + PI_EXTENSION_TIMEOUT_HEADROOM_MS;
}

function getMcpServerName(targetCfg) {
  return targetCfg.mcpServerName || "agent-memory";
}

export const MANAGED_HOOK_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "Stop",
]);

const CURSOR_HOOK_EVENT_MAP = Object.freeze({
  SessionStart: "sessionStart",
  UserPromptSubmit: "beforeSubmitPrompt",
  PreCompact: "preCompact",
  Stop: "stop",
});

const MANAGED_HOOK_COMMAND_RE =
  /(?:^|[\s/"'])agent-memory(?:\.mjs)?["']?\s+hook\s+(claude|cursor|codex)\s+(SessionStart|UserPromptSubmit|PreCompact|Stop)(?:\s|$)/i;

function formatHookCommand(cliCommand, targetName, eventName) {
  const cmd = String(cliCommand || "agent-memory").trim() || "agent-memory";
  const safeCmd = /^[A-Za-z0-9_./:@%+=,-]+$/.test(cmd) ? cmd : JSON.stringify(cmd);
  return `${safeCmd} hook ${targetName} ${eventName}`;
}

export function isManagedHookCommand(command, targetName = null) {
  if (typeof command !== "string") return false;
  const match = command.match(MANAGED_HOOK_COMMAND_RE);
  if (!match) return false;
  if (targetName && match[1].toLowerCase() !== String(targetName).toLowerCase()) {
    return false;
  }
  return true;
}

function resolveHooksConfigPath(name, targetCfg) {
  if (!targetCfg || typeof targetCfg !== "object") return null;
  if (targetCfg.hooksConfigPath) return targetCfg.hooksConfigPath;
  if (!targetCfg.dir) return null;
  if (name === "claude") return path.join(targetCfg.dir, "settings.json");
  if (name === "codex" || name === "cursor") return path.join(targetCfg.dir, "hooks.json");
  return null;
}

function readHooksJson(jsonPath) {
  if (!fs.existsSync(jsonPath)) return {};
  const raw = fs.readFileSync(jsonPath, "utf8").trim();
  if (!raw) return {};
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(`Failed to parse hooks JSON at ${jsonPath}: ${reason}`, { cause: err });
    wrapped.code = "ERR_INVALID_HOOKS_JSON";
    wrapped.filePath = jsonPath;
    wrapped.reason = reason;
    throw wrapped;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    const reason = "root JSON value must be an object";
    const wrapped = new Error(`Failed to parse hooks JSON at ${jsonPath}: ${reason}`);
    wrapped.code = "ERR_INVALID_HOOKS_JSON";
    wrapped.filePath = jsonPath;
    wrapped.reason = reason;
    throw wrapped;
  }
  return doc;
}

function upsertClaudeStyleHooks(
  jsonPath,
  targetName,
  cliCommand,
  { dryRun = false, timeoutSec = 10 } = {},
) {
  const exists = fs.existsSync(jsonPath);
  const doc = readHooksJson(jsonPath);
  const hadHooksObj = Boolean(doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks));
  const prevHooks = hadHooksObj ? doc.hooks : {};
  const nextHooks = { ...prevHooks };

  for (const eventName of MANAGED_HOOK_EVENTS) {
    const desiredEntry = {
      hooks: [
        {
          type: "command",
          command: formatHookCommand(cliCommand, targetName, eventName),
          timeout: timeoutSec,
        },
      ],
    };
    const prevList = Array.isArray(prevHooks[eventName]) ? prevHooks[eventName] : [];
    const nextList = [];
    let placed = false;

    for (const group of prevList) {
      if (group && typeof group === "object" && !Array.isArray(group) && Array.isArray(group.hooks)) {
        const hadManaged = group.hooks.some((h) => isManagedHookCommand(h?.command, targetName));
        if (!hadManaged) {
          nextList.push(group);
          continue;
        }
        const remainingHooks = group.hooks.filter((h) => !isManagedHookCommand(h?.command, targetName));
        if (remainingHooks.length > 0) {
          nextList.push({ ...group, hooks: remainingHooks });
        } else if (!placed) {
          nextList.push(desiredEntry);
          placed = true;
        }
      } else if (group && typeof group === "object" && isManagedHookCommand(group.command, targetName)) {
        if (!placed) {
          nextList.push(desiredEntry);
          placed = true;
        }
      } else {
        nextList.push(group);
      }
    }

    if (!placed) {
      nextList.push(desiredEntry);
    }
    nextHooks[eventName] = nextList;
  }

  if (exists && hadHooksObj && JSON.stringify(prevHooks) === JSON.stringify(nextHooks)) {
    return {
      path: jsonPath,
      changed: false,
      events: [...MANAGED_HOOK_EVENTS],
      ...(dryRun ? { dryRun: true, action: "unchanged" } : {}),
    };
  }
  if (dryRun) {
    return {
      path: jsonPath,
      changed: true,
      dryRun: true,
      action: exists ? "update" : "create",
      events: [...MANAGED_HOOK_EVENTS],
    };
  }

  const nextDoc = { ...doc, hooks: nextHooks };
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, events: [...MANAGED_HOOK_EVENTS] };
}

function removeClaudeStyleHooks(jsonPath, targetName, { dryRun = false } = {}) {
  if (!fs.existsSync(jsonPath)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "absent" } : {}) };
  }
  const doc = readHooksJson(jsonPath);
  if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }

  const nextHooks = {};
  const removedEvents = [];

  for (const [eventName, groupList] of Object.entries(doc.hooks)) {
    if (!Array.isArray(groupList)) {
      nextHooks[eventName] = groupList;
      continue;
    }
    let eventModified = false;
    const nextList = [];
    for (const group of groupList) {
      if (group && typeof group === "object" && !Array.isArray(group) && Array.isArray(group.hooks)) {
        const hadManaged = group.hooks.some((h) => isManagedHookCommand(h?.command, targetName));
        if (!hadManaged) {
          nextList.push(group);
          continue;
        }
        eventModified = true;
        const remainingHooks = group.hooks.filter((h) => !isManagedHookCommand(h?.command, targetName));
        if (remainingHooks.length > 0) {
          nextList.push({ ...group, hooks: remainingHooks });
        }
      } else if (group && typeof group === "object" && isManagedHookCommand(group.command, targetName)) {
        eventModified = true;
      } else {
        nextList.push(group);
      }
    }
    if (eventModified) {
      removedEvents.push(eventName);
      if (nextList.length > 0) {
        nextHooks[eventName] = nextList;
      }
    } else {
      nextHooks[eventName] = groupList;
    }
  }

  if (removedEvents.length === 0) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return { path: jsonPath, changed: true, dryRun: true, action: "remove", events: removedEvents };
  }

  const nextDoc = { ...doc };
  if (Object.keys(nextHooks).length === 0) {
    delete nextDoc.hooks;
  } else {
    nextDoc.hooks = nextHooks;
  }
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, removed: true, events: removedEvents };
}

function upsertCursorHooks(jsonPath, cliCommand, { dryRun = false } = {}) {
  const exists = fs.existsSync(jsonPath);
  const doc = readHooksJson(jsonPath);
  const hadHooksObj = Boolean(doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks));
  const prevHooks = hadHooksObj ? doc.hooks : {};
  const nextHooks = { ...prevHooks };
  const version = doc.version ?? 1;

  for (const canonicalEvent of MANAGED_HOOK_EVENTS) {
    const cursorEvent = CURSOR_HOOK_EVENT_MAP[canonicalEvent];
    const desiredEntry = {
      command: formatHookCommand(cliCommand, "cursor", canonicalEvent),
    };
    const prevList = Array.isArray(prevHooks[cursorEvent]) ? prevHooks[cursorEvent] : [];
    const nextList = [];
    let placed = false;

    for (const item of prevList) {
      if (item && typeof item === "object" && isManagedHookCommand(item.command, "cursor")) {
        if (!placed) {
          nextList.push(desiredEntry);
          placed = true;
        }
      } else {
        nextList.push(item);
      }
    }
    if (!placed) {
      nextList.push(desiredEntry);
    }
    nextHooks[cursorEvent] = nextList;
  }

  if (exists && doc.version === version && hadHooksObj && JSON.stringify(prevHooks) === JSON.stringify(nextHooks)) {
    return {
      path: jsonPath,
      changed: false,
      events: [...MANAGED_HOOK_EVENTS],
      ...(dryRun ? { dryRun: true, action: "unchanged" } : {}),
    };
  }
  if (dryRun) {
    return {
      path: jsonPath,
      changed: true,
      dryRun: true,
      action: exists ? "update" : "create",
      events: [...MANAGED_HOOK_EVENTS],
    };
  }

  const nextDoc = { ...doc, version, hooks: nextHooks };
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, events: [...MANAGED_HOOK_EVENTS] };
}

function removeCursorHooks(jsonPath, { dryRun = false } = {}) {
  if (!fs.existsSync(jsonPath)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "absent" } : {}) };
  }
  const doc = readHooksJson(jsonPath);
  if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }

  const nextHooks = {};
  const removedEvents = [];

  for (const [eventName, items] of Object.entries(doc.hooks)) {
    if (!Array.isArray(items)) {
      nextHooks[eventName] = items;
      continue;
    }
    const nextList = items.filter((item) => !(item && typeof item === "object" && isManagedHookCommand(item.command, "cursor")));
    if (nextList.length !== items.length) {
      removedEvents.push(eventName);
      if (nextList.length > 0) {
        nextHooks[eventName] = nextList;
      }
    } else {
      nextHooks[eventName] = items;
    }
  }

  if (removedEvents.length === 0) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return { path: jsonPath, changed: true, dryRun: true, action: "remove", events: removedEvents };
  }

  const nextDoc = { ...doc };
  if (Object.keys(nextHooks).length === 0) {
    delete nextDoc.hooks;
  } else {
    nextDoc.hooks = nextHooks;
  }
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, removed: true, events: removedEvents };
}

export function upsertTargetHooks(targetName, hooksConfigPath, cliCommand, { dryRun = false, timeoutSec = 10 } = {}) {
  if (targetName === "cursor") {
    return upsertCursorHooks(hooksConfigPath, cliCommand, { dryRun });
  }
  return upsertClaudeStyleHooks(hooksConfigPath, targetName, cliCommand, { dryRun, timeoutSec });
}

export function removeTargetHooks(targetName, hooksConfigPath, { dryRun = false } = {}) {
  if (targetName === "cursor") {
    return removeCursorHooks(hooksConfigPath, { dryRun });
  }
  return removeClaudeStyleHooks(hooksConfigPath, targetName, { dryRun });
}

export function hasManagedTargetHooks(targetName, hooksConfigPath) {
  if (!hooksConfigPath || !fs.existsSync(hooksConfigPath)) return false;
  try {
    const doc = readHooksJson(hooksConfigPath);
    if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) return false;
    for (const items of Object.values(doc.hooks)) {
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        if (isManagedHookCommand(item.command, targetName)) return true;
        if (Array.isArray(item.hooks) && item.hooks.some((h) => isManagedHookCommand(h?.command, targetName))) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function createHooksLifecycleMixin(targetName, hooksResultKey) {
  return {
    onSkip: (out, check, ctx) => {
      const hooksPath = resolveHooksConfigPath(targetName, ctx.cfg?.targets?.[targetName]);
      if (hooksPath) {
        out[hooksResultKey] = buildSkippedTargetResult(hooksPath, check.reason, { dryRun: ctx.dryRun });
      }
    },
    afterInstall: (out, targetCfg, ctx) => {
      const hooksPath = resolveHooksConfigPath(targetName, targetCfg);
      if (!hooksPath) return;
      out[hooksResultKey] = runTargetStep(hooksPath, () =>
        upsertTargetHooks(targetName, hooksPath, ctx.cliCommand, {
          dryRun: ctx.dryRun,
          timeoutSec: ctx.hookTimeoutSec,
        }),
      );
    },
    afterUninstall: (out, targetCfg, ctx) => {
      const hooksPath = resolveHooksConfigPath(targetName, targetCfg);
      if (!hooksPath) return;
      out[hooksResultKey] = runTargetStep(hooksPath, () =>
        removeTargetHooks(targetName, hooksPath, { dryRun: ctx.dryRun }),
      );
    },
  };
}

function createJsonMcpTargetDescriptor(name, resultKey, { installOptions, ...extra } = {}) {
  return {
    name,
    resultKey,
    resolvePath: (targetCfg) => targetCfg.mcpConfigPath,
    install: (targetPath, targetCfg, ctx) =>
      upsertMcpJson(targetPath, getMcpServerName(targetCfg), ctx.mcpEntry, {
        dryRun: ctx.dryRun,
        ...(installOptions ? installOptions(ctx) : {}),
      }),
    uninstall: (targetPath, targetCfg, ctx) =>
      removeMcpJsonEntry(targetPath, getMcpServerName(targetCfg), { dryRun: ctx.dryRun }),
    ...extra,
  };
}

const TARGET_DESCRIPTORS = Object.freeze([
  createJsonMcpTargetDescriptor("alma", "almaMcp", {
    resolvePath: (targetCfg) => path.join(targetCfg.dir, "mcp.json"),
    installOptions: (ctx) => ({ removeKeys: ctx.removeLegacyAlmaMemory ? ["alma-memory"] : [] }),
    onSkip: (out, check, ctx) => {
      out.almaSettings = {
        skipped: true,
        reason: check.reason,
        ...(ctx.dryRun ? { dryRun: true } : {}),
      };
    },
    afterInstall: async (out, targetCfg, ctx) => {
      out.almaSettings = await configureAlmaAutoRetrieve(targetCfg, {
        fetchImpl: ctx.fetchImpl,
        snapshotPath: ctx.snapshotPath,
        dryRun: ctx.dryRun,
      });
    },
    afterUninstall: async (out, targetCfg, ctx) => {
      out.almaSettings = await restoreAlmaSettingsSnapshot(targetCfg, {
        fetchImpl: ctx.fetchImpl,
        snapshotPath: ctx.snapshotPath,
        dryRun: ctx.dryRun,
      });
    },
  }),
  createJsonMcpTargetDescriptor("antigravity", "antigravityMcp"),
  {
    name: "pi",
    resultKey: "piExtension",
    resolvePath: (targetCfg) => path.join(targetCfg.dir, "extensions", "agent-memory.ts"),
    canInstall: (ctx) => Boolean(ctx.piExtensionSrc && fs.existsSync(ctx.piExtensionSrc)),
    install: (extDest, _targetCfg, ctx) => {
      const piTimeoutMs = derivePiExtensionTimeoutMs(ctx.cfg);
      const raw = fs
        .readFileSync(ctx.piExtensionSrc, "utf8")
        .replaceAll("__AGENT_MEMORY_MCP__", () => ctx.mcpCommand)
        .replaceAll("__AGENT_MEMORY_PI_TIMEOUT_MS__", () => String(piTimeoutMs))
        .replace(PI_PROMPT_FILTER_PLACEHOLDER_RE, () => renderStandalonePromptFilter());
      const prev = fs.existsSync(extDest) ? fs.readFileSync(extDest, "utf8") : null;
      if (prev === raw) {
        return { path: extDest, changed: false, ...(ctx.dryRun ? { dryRun: true, action: "unchanged" } : {}) };
      }
      if (ctx.dryRun) {
        return { path: extDest, changed: true, dryRun: true, action: prev === null ? "create" : "update" };
      }
      const mode = existingFileMode(extDest);
      atomicWriteText(extDest, raw, mode !== undefined ? { mode } : undefined);
      return { path: extDest, changed: true };
    },
    uninstall: (extDest, _targetCfg, ctx) => {
      if (!fs.existsSync(extDest)) {
        return { path: extDest, changed: false, ...(ctx.dryRun ? { dryRun: true, action: "absent" } : {}) };
      }
      if (ctx.dryRun) {
        return { path: extDest, changed: true, dryRun: true, action: "remove" };
      }
      fs.unlinkSync(extDest);
      return { path: extDest, changed: true, removed: true };
    },
  },
  createJsonMcpTargetDescriptor("claude", "claudeMcp", createHooksLifecycleMixin("claude", "claudeHooks")),
  {
    name: "codex",
    resultKey: "codexMcp",
    resolvePath: (targetCfg) => targetCfg.configPath,
    install: (tomlPath, targetCfg, ctx) =>
      upsertCodexMcpToml(tomlPath, getMcpServerName(targetCfg), ctx.mcpEntry, { dryRun: ctx.dryRun }),
    uninstall: (tomlPath, targetCfg, ctx) =>
      removeCodexMcpToml(tomlPath, getMcpServerName(targetCfg), { dryRun: ctx.dryRun }),
    ...createHooksLifecycleMixin("codex", "codexHooks"),
  },
  createJsonMcpTargetDescriptor("cursor", "cursorMcp", createHooksLifecycleMixin("cursor", "cursorHooks")),
]);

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
  const ctx = {
    cfg,
    mcpCommand,
    cliCommand,
    hookTimeoutSec: Math.max(10, Math.ceil(derivePiExtensionTimeoutMs(cfg) / 1000)),
    mcpEntry: { command: mcpCommand, args: [] },
    piExtensionSrc,
    fetchImpl,
    snapshotPath: resolveAlmaSnapshotPath(cfg),
    dryRun,
    removeLegacyAlmaMemory,
  };
  const { selected, explicitlySelected } = resolveTargetSet(cfg, { targets, detect });

  for (const descriptor of TARGET_DESCRIPTORS) {
    const targetCfg = cfg.targets?.[descriptor.name];
    if (!selected.has(descriptor.name) || !targetCfg) continue;
    if (descriptor.canInstall && !descriptor.canInstall(ctx)) continue;

    const targetPath = descriptor.resolvePath(targetCfg);
    const check = explicitlySelected
      ? { skip: false }
      : shouldSkipMissingTarget(descriptor.name, targetCfg, { force });
    if (check.skip) {
      out[descriptor.resultKey] = buildSkippedTargetResult(targetPath, check.reason, { dryRun });
      descriptor.onSkip?.(out, check, ctx);
      continue;
    }

    out[descriptor.resultKey] = runTargetStep(targetPath, () =>
      descriptor.install(targetPath, targetCfg, ctx),
    );
    if (descriptor.afterInstall) {
      await descriptor.afterInstall(out, targetCfg, ctx);
    }
  }

  return out;
}

function hasManagedJsonMcpEntry(jsonPath, serverName) {
  if (!jsonPath || !fs.existsSync(jsonPath)) return false;
  try {
    const doc = readMcpJson(jsonPath);
    return Boolean(
      doc.mcpServers &&
        typeof doc.mcpServers === "object" &&
        !Array.isArray(doc.mcpServers) &&
        Object.hasOwn(doc.mcpServers, serverName),
    );
  } catch {
    return false;
  }
}

function hasManagedCodexTomlEntry(tomlPath, serverName) {
  if (!tomlPath || !fs.existsSync(tomlPath)) return false;
  try {
    const raw = fs.readFileSync(tomlPath, "utf8");
    const { lines } = splitTomlLines(raw);
    return findTomlSectionBounds(lines, serverName).headerIdx !== -1;
  } catch {
    return false;
  }
}

function hasManagedMarkerBlock(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return inspectMarkerBlock(raw).status !== "missing";
  } catch {
    return false;
  }
}

function inspectDisabledTargetOrphans(cfg, selected) {
  const warnings = [];
  for (const name of KNOWN_TARGETS) {
    if (selected.has(name)) continue;
    const targetCfg = cfg.targets?.[name];
    if (!targetCfg) continue;

    const artifacts = [];
    const serverName = getMcpServerName(targetCfg);
    if (name === "alma") {
      const mcpPath = targetCfg.dir ? path.join(targetCfg.dir, "mcp.json") : null;
      if (hasManagedJsonMcpEntry(mcpPath, serverName)) artifacts.push("MCP entry");
    } else if (name === "antigravity") {
      if (hasManagedJsonMcpEntry(targetCfg.mcpConfigPath, serverName)) artifacts.push("MCP entry");
    } else if (name === "claude" || name === "cursor") {
      if (hasManagedJsonMcpEntry(targetCfg.mcpConfigPath, serverName)) artifacts.push("MCP entry");
      if (hasManagedTargetHooks(name, resolveHooksConfigPath(name, targetCfg))) artifacts.push("hooks");
    } else if (name === "codex") {
      if (hasManagedCodexTomlEntry(targetCfg.configPath, serverName)) artifacts.push("MCP entry");
      if (hasManagedTargetHooks(name, resolveHooksConfigPath(name, targetCfg))) artifacts.push("hooks");
    } else if (name === "pi") {
      const extPath = targetCfg.dir ? path.join(targetCfg.dir, "extensions", "agent-memory.ts") : null;
      if (extPath && fs.existsSync(extPath)) artifacts.push("Pi extension");
    }

    const markerPath = resolveMarkerFilePath(name, targetCfg);
    if (hasManagedMarkerBlock(markerPath)) {
      artifacts.push("memory markers");
    }

    if (artifacts.length > 0) {
      warnings.push(
        `Disabled target "${name}" still has managed agent-memory ${artifacts.join(" and ")} on disk. Pass --target ${name} or --all to remove.`,
      );
    }
  }
  return warnings;
}

export async function uninstallTargetIntegrations(
  cfg,
  { fetchImpl = fetch, dryRun = false, targets = null, detect = false, all = false } = {},
) {
  const out = {
    ...(dryRun ? { dryRun: true } : {}),
    markers: {},
  };
  const ctx = {
    cfg,
    fetchImpl,
    snapshotPath: resolveAlmaSnapshotPath(cfg),
    dryRun,
  };
  const { selected, explicitlySelected } = resolveTargetSet(cfg, { targets, detect, all });

  for (const name of KNOWN_TARGETS) {
    if (!selected.has(name)) continue;
    const targetCfg = cfg.targets?.[name];
    if (!targetCfg) continue;
    if (!explicitlySelected && targetCfg.injectPrompt === false) continue;
    const targetPath = resolveMarkerFilePath(name, targetCfg);
    if (!targetPath) continue;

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

  for (const descriptor of TARGET_DESCRIPTORS) {
    const targetCfg = cfg.targets?.[descriptor.name];
    if (!selected.has(descriptor.name) || !targetCfg) continue;

    const targetPath = descriptor.resolvePath(targetCfg);
    out[descriptor.resultKey] = runTargetStep(targetPath, () =>
      descriptor.uninstall(targetPath, targetCfg, ctx),
    );
    if (descriptor.afterUninstall) {
      await descriptor.afterUninstall(out, targetCfg, ctx);
    }
  }

  if (!explicitlySelected) {
    const warnings = inspectDisabledTargetOrphans(cfg, selected);
    if (warnings.length > 0) {
      out.warnings = warnings;
    }
  }

  return out;
}
