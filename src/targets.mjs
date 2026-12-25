/**
 * Target synchronization:
 *   1. Injects shared L0 (MEMORY.md) + L0.5 (RECENT.md) + L1 (INDEX.md) into Alma,
 *      Pi, Antigravity, and (when enabled) Claude Code and Codex CLI using safe
 *      marker blocks that never disturb Magpie or user-authored rules.
 *   2. Registers the unified `agent-memory` MCP server in Alma, Antigravity,
 *      Claude Code, Codex CLI, and Cursor.
 *   3. Installs the Pi side-model Recommender extension.
 */

import fs from "node:fs";
import path from "node:path";

import { getTargetMode, isEnabled } from "./config.mjs";
import { readCurrentMemory } from "./dreaming.mjs";
import { readExplicitMemoriesMarkdown } from "./explicit.mjs";
import { getTargetMemoryTemplates } from "./i18n.mjs";
import { readRecentConversations } from "./recent.mjs";
import { atomicWriteText, upsertMarkerBlock } from "./utils.mjs";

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

export const KNOWN_TARGETS = Object.freeze([
  "alma",
  "pi",
  "antigravity",
  "claude",
  "codex",
  "cursor",
]);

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

function dirExists(dirPath) {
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
      return dirExists(cfg.targets?.alma?.dir);
    case "pi":
      return dirExists(cfg.targets?.pi?.dir);
    case "antigravity": {
      const mcpDir = cfg.targets?.antigravity?.mcpConfigPath
        ? path.dirname(cfg.targets.antigravity.mcpConfigPath)
        : null;
      const geminiDir = cfg.targets?.antigravity?.geminiFile
        ? path.dirname(cfg.targets.antigravity.geminiFile)
        : null;
      return dirExists(mcpDir) || dirExists(geminiDir);
    }
    case "claude":
      return dirExists(cfg.targets?.claude?.dir);
    case "codex":
      return dirExists(cfg.targets?.codex?.dir);
    case "cursor":
      return dirExists(cfg.targets?.cursor?.dir);
    default:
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
  if (name === "claude" && targetCfg.claudeFile) return path.dirname(targetCfg.claudeFile);
  if (name === "codex") {
    if (targetCfg.agentsFile) return path.dirname(targetCfg.agentsFile);
    if (targetCfg.configPath) return path.dirname(targetCfg.configPath);
  }
  if (name === "cursor" && targetCfg.mcpConfigPath) return path.dirname(targetCfg.mcpConfigPath);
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
  if (
    isEnabled(cfg.targets?.claude, false) &&
    cfg.targets?.claude?.injectPrompt !== false &&
    cfg.targets?.claude?.claudeFile
  ) {
    list.push(["claude", cfg.targets.claude.claudeFile, cfg.targets.claude]);
  }
  if (
    isEnabled(cfg.targets?.codex, false) &&
    cfg.targets?.codex?.injectPrompt !== false &&
    cfg.targets?.codex?.agentsFile
  ) {
    list.push(["codex", cfg.targets.codex.agentsFile, cfg.targets.codex]);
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
  const eol = prev.includes("\r\n") ? "\r\n" : "\n";
  const commandLine = `command = ${formatTomlString(entry.command)}`;
  const argsLine = `args = ${formatTomlStringArray(entry.args)}`;

  let next;
  if (!prev.trim()) {
    const header = `[mcp_servers.${formatTomlKeySegment(serverName)}]`;
    next = `${header}${eol}${commandLine}${eol}${argsLine}${eol}`;
  } else {
    const hasTrailingNewline = prev.endsWith("\n");
    const rawLines = prev.split(/\r?\n/);
    if (hasTrailingNewline && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }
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
  const eol = prev.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = prev.endsWith("\n");
  const rawLines = prev.split(/\r?\n/);
  if (hasTrailingNewline && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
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
  const mcpEntry = { command: mcpCommand, args: [] };
  const snapshotPath = resolveAlmaSnapshotPath(cfg);
  const { selected, explicitlySelected } = resolveInstallTargetSet(cfg, { targets, detect });

  if (selected.has("alma") && cfg.targets?.alma) {
    const mcpPath = path.join(cfg.targets.alma.dir, "mcp.json");
    const check = explicitlySelected ? { skip: false } : shouldSkipMissingTarget("alma", cfg.targets.alma, { force });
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

  if (selected.has("antigravity") && cfg.targets?.antigravity) {
    const mcpPath = cfg.targets.antigravity.mcpConfigPath;
    const check = explicitlySelected
      ? { skip: false }
      : shouldSkipMissingTarget("antigravity", cfg.targets.antigravity, { force });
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

  if (selected.has("pi") && cfg.targets?.pi && piExtensionSrc && fs.existsSync(piExtensionSrc)) {
    const extDest = path.join(cfg.targets.pi.dir, "extensions", "agent-memory.ts");
    const check = explicitlySelected ? { skip: false } : shouldSkipMissingTarget("pi", cfg.targets.pi, { force });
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

  if (selected.has("claude") && cfg.targets?.claude) {
    const mcpPath = cfg.targets.claude.mcpConfigPath;
    const check = explicitlySelected ? { skip: false } : shouldSkipMissingTarget("claude", cfg.targets.claude, { force });
    if (check.skip) {
      out.claudeMcp = {
        path: mcpPath,
        changed: false,
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
    } else {
      const serverName = cfg.targets.claude.mcpServerName || "agent-memory";
      out.claudeMcp = runTargetStep(mcpPath, () => upsertMcpJson(mcpPath, serverName, mcpEntry, { dryRun }));
    }
  }

  if (selected.has("codex") && cfg.targets?.codex) {
    const tomlPath = cfg.targets.codex.configPath;
    const check = explicitlySelected ? { skip: false } : shouldSkipMissingTarget("codex", cfg.targets.codex, { force });
    if (check.skip) {
      out.codexMcp = {
        path: tomlPath,
        changed: false,
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
    } else {
      const serverName = cfg.targets.codex.mcpServerName || "agent-memory";
      out.codexMcp = runTargetStep(tomlPath, () => upsertCodexMcpToml(tomlPath, serverName, mcpEntry, { dryRun }));
    }
  }

  if (selected.has("cursor") && cfg.targets?.cursor) {
    const mcpPath = cfg.targets.cursor.mcpConfigPath;
    const check = explicitlySelected ? { skip: false } : shouldSkipMissingTarget("cursor", cfg.targets.cursor, { force });
    if (check.skip) {
      out.cursorMcp = {
        path: mcpPath,
        changed: false,
        skipped: true,
        reason: check.reason,
        ...(dryRun ? { dryRun: true } : {}),
      };
    } else {
      const serverName = cfg.targets.cursor.mcpServerName || "agent-memory";
      out.cursorMcp = runTargetStep(mcpPath, () => upsertMcpJson(mcpPath, serverName, mcpEntry, { dryRun }));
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

  if (isEnabled(cfg.targets?.claude, false)) {
    const mcpPath = cfg.targets.claude.mcpConfigPath;
    const serverName = cfg.targets.claude.mcpServerName || "agent-memory";
    out.claudeMcp = runTargetStep(mcpPath, () => removeMcpJsonEntry(mcpPath, serverName, { dryRun }));
  }

  if (isEnabled(cfg.targets?.codex, false)) {
    const tomlPath = cfg.targets.codex.configPath;
    const serverName = cfg.targets.codex.mcpServerName || "agent-memory";
    out.codexMcp = runTargetStep(tomlPath, () => removeCodexMcpToml(tomlPath, serverName, { dryRun }));
  }

  if (isEnabled(cfg.targets?.cursor, false)) {
    const mcpPath = cfg.targets.cursor.mcpConfigPath;
    const serverName = cfg.targets.cursor.mcpServerName || "agent-memory";
    out.cursorMcp = runTargetStep(mcpPath, () => removeMcpJsonEntry(mcpPath, serverName, { dryRun }));
  }

  return out;
}
