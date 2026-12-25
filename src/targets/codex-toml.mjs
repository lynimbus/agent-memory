/**
 * Zero-dependency, layout-preserving Codex TOML state machine.
 *
 * Design intent:
 * Codex CLI stores user preferences, comments, formatting, and unrelated tables in
 * `~/.codex/config.toml`. Rather than pulling in an external TOML parser/serializer
 * (which would add a runtime dependency and reformat or drop comments/key ordering),
 * this module implements a minimal line-oriented state machine that tracks multiline
 * strings and array bracket depth so both read-only inspection (`doctor`) and
 * targeted edits (`upsertCodexMcpToml` / `removeCodexMcpToml`) agree on section and
 * key boundaries while preserving all surrounding text, comments, and EOL style.
 */

import fs from "node:fs";

import { atomicWriteText, existingFileMode } from "../utils.mjs";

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

function decodeBasicStringEscape(esc) {
  if (esc === '"' || esc === "\\") return esc;
  if (esc === "n") return "\n";
  if (esc === "r") return "\r";
  if (esc === "t") return "\t";
  if (esc === "b") return "\b";
  if (esc === "f") return "\f";
  return esc;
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
          val += decodeBasicStringEscape(raw[i + 1]);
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
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inQuote = null;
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

/**
 * Advance multiline string delimiter (`"""` / `'''` / null) and array bracket depth
 * across a single line, ignoring brackets inside strings and trailing `#` comments.
 */
function advanceTomlLineState(line, { inMulti = null, bracketDepth = 0 } = {}) {
  let multi = inMulti;
  let depth = bracketDepth;
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (multi) {
      if (multi === '"""' && line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith(multi, i)) {
        i += 3;
        multi = null;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (ch === "#") break;
    if (line.startsWith('"""', i)) {
      multi = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      multi = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (line[i] === "\\") i += 2;
        else if (line[i] === '"') {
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
    if (ch === "[") depth += 1;
    else if (ch === "]") depth = Math.max(0, depth - 1);
    i += 1;
  }
  return { inMulti: multi, bracketDepth: depth };
}

function splitTomlLines(raw) {
  const hasTrailingNewline = raw.endsWith("\n");
  const lines = raw.split(/\r?\n/);
  if (hasTrailingNewline && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function findTomlSectionBounds(lines, serverName) {
  let state = { inMulti: null, bracketDepth: 0 };
  let headerIdx = -1;
  let sectionEnd = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (state.inMulti === null && state.bracketDepth === 0) {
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
    state = advanceTomlLineState(line, state);
  }

  return { headerIdx, sectionEnd };
}

function findTomlKeySpan(lines, startIdx, endIdx, keyName) {
  const keyRe = new RegExp(`^\\s*${keyName}\\s*=`);
  let state = { inMulti: null, bracketDepth: 0 };
  for (let i = startIdx; i < endIdx; i += 1) {
    const line = lines[i];
    if (state.inMulti === null && state.bracketDepth === 0 && keyRe.test(line)) {
      const eqIdx = line.indexOf("=");
      const rhs = line.slice(eqIdx + 1);
      let spanEnd = i;
      let rhsState = advanceTomlLineState(rhs, { inMulti: null, bracketDepth: 0 });
      while ((rhsState.inMulti !== null || rhsState.bracketDepth > 0) && spanEnd + 1 < endIdx) {
        spanEnd += 1;
        rhsState = advanceTomlLineState(lines[spanEnd], rhsState);
      }
      return { start: i, end: spanEnd };
    }
    state = advanceTomlLineState(line, state);
  }
  return null;
}

function parseTomlStringValue(rhsText) {
  const trimmed = rhsText.trimStart();
  if (trimmed.startsWith('"""')) {
    let i = 3;
    if (trimmed[i] === "\n") i += 1;
    else if (trimmed.startsWith("\r\n", i)) i += 2;
    let val = "";
    while (i < trimmed.length) {
      if (trimmed.startsWith('"""', i)) return val;
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        val += decodeBasicStringEscape(trimmed[i + 1]);
        i += 2;
      } else {
        val += trimmed[i];
        i += 1;
      }
    }
    return null;
  }
  if (trimmed.startsWith("'''")) {
    let start = 3;
    if (trimmed[start] === "\n") start += 1;
    else if (trimmed.startsWith("\r\n", start)) start += 2;
    const end = trimmed.indexOf("'''", start);
    return end === -1 ? null : trimmed.slice(start, end);
  }
  if (trimmed.startsWith('"')) {
    let val = "";
    let i = 1;
    while (i < trimmed.length) {
      if (trimmed[i] === "\\") {
        if (i + 1 >= trimmed.length) return null;
        val += decodeBasicStringEscape(trimmed[i + 1]);
        i += 2;
      } else if (trimmed[i] === '"') {
        return val;
      } else {
        val += trimmed[i];
        i += 1;
      }
    }
    return null;
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    return end === -1 ? null : trimmed.slice(1, end);
  }
  return null;
}

/**
 * Read-only inspection of a Codex `config.toml` document using the same state machine
 * as `upsertCodexMcpToml` and `removeCodexMcpToml`.
 */
export function inspectCodexMcpTomlContent(raw, serverName) {
  const lines = splitTomlLines(String(raw ?? ""));
  const { headerIdx, sectionEnd } = findTomlSectionBounds(lines, serverName);
  if (headerIdx === -1) {
    return { found: false, command: null };
  }
  const bodyLines = lines.slice(headerIdx + 1, sectionEnd);
  const cmdSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "command");
  if (!cmdSpan) {
    return { found: true, command: null };
  }
  const spanLines = bodyLines.slice(cmdSpan.start, cmdSpan.end + 1);
  const eqIdx = spanLines[0].indexOf("=");
  const rhsText = [spanLines[0].slice(eqIdx + 1), ...spanLines.slice(1)].join("\n");
  const command = parseTomlStringValue(rhsText);
  return { found: true, command: command || null };
}

function updateSectionBodyLines(bodyLines, commandLine, argsLine) {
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
    // Re-locate `args` after mutating `bodyLines` above: replacing a multi-line `args`
    // array with a single line changes line indices, so any earlier span is stale.
    const currentArgsSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "args");
    bodyLines.splice(currentArgsSpan ? currentArgsSpan.start : 0, 0, commandLine);
  } else if (!argsSpan) {
    // Re-locate `command` after mutating `bodyLines` above so `args` is inserted
    // immediately after the updated `command` line at its current index.
    const currentCmdSpan = findTomlKeySpan(bodyLines, 0, bodyLines.length, "command");
    bodyLines.splice(currentCmdSpan ? currentCmdSpan.end + 1 : 0, 0, argsLine);
  }
  return bodyLines;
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
    const rawLines = splitTomlLines(prev);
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
      const bodyLines = updateSectionBodyLines(
        rawLines.slice(headerIdx + 1, sectionEnd),
        commandLine,
        argsLine,
      );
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
  const rawLines = splitTomlLines(prev);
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
