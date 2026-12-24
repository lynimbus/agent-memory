/**
 * Shared utilities: atomic file writes, process lock, timestamp helpers,
 * basic text helpers, and marker-block markdown merging.
 * Re-exports message cleaning and text search helpers for backward compatibility.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stripMemoryMarkers } from "./message-clean.mjs";

export const MARKER_BEGIN = "<!-- agent-memory:begin -->";
export const MARKER_END = "<!-- agent-memory:end -->";

const MEMORY_MARKER_BEGIN_RE = /<!--\s*agent-memory\s*:\s*begin\s*-->/i;
const MEMORY_MARKER_END_RE = /<!--\s*agent-memory\s*:\s*end\s*-->/gi;
export function safeChmodSync(targetPath, mode) {
  if (process.platform === "win32" || mode === null || mode === undefined) return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch (err) {
    if (
      err?.code === "ENOENT" ||
      err?.code === "ENOSYS" ||
      err?.code === "EOPNOTSUPP" ||
      err?.code === "EINVAL" ||
      err?.code === "EPERM"
    ) {
      return;
    }
    throw err;
  }
}

export function atomicWriteText(targetPath, content, { mode = 0o600, dirMode = 0o700 } = {}) {
  const mkdirOpts = dirMode !== null && dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true };
  fs.mkdirSync(path.dirname(targetPath), mkdirOpts);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  const writeOpts = mode !== null && mode !== undefined ? { encoding: "utf8", mode } : "utf8";
  fs.writeFileSync(tmpPath, content, writeOpts);
  safeChmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, targetPath);
}

export async function withLock(lockPath, fn, { enabled = true, staleMs = 15 * 60_000 } = {}) {
  if (!enabled) return await fn();
  const lockDir = path.dirname(lockPath);
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  safeChmodSync(lockDir, 0o700);
  let fd = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      safeChmodSync(lockPath, 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      throw new Error(`agent-memory lock is held: ${lockPath}`);
    }
  }
  try {
    return await fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export function sanitizeSingleLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

export function truncateText(text, maxChars = 1200) {
  const s = String(text ?? "").trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

// Timestamps below 1e12 (~year 2001 in ms) are treated as Unix seconds rather than milliseconds.
const UNIX_MS_THRESHOLD = 1e12;

export function toIsoAndMs(raw, fallbackDate = new Date()) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < UNIX_MS_THRESHOLD ? raw * 1000 : raw;
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      const ms = n < UNIX_MS_THRESHOLD ? n * 1000 : n;
      return { iso: new Date(ms).toISOString(), ms };
    }
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      return { iso: dt.toISOString(), ms: dt.getTime() };
    }
  }
  const ms = fallbackDate.getTime();
  return { iso: fallbackDate.toISOString(), ms };
}

export function parseTimeBoundMs(raw, { isEnd = false } = {}) {
  if (!raw || !String(raw).trim()) return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const suffix = isEnd ? "T23:59:59.999Z" : "T00:00:00.000Z";
    const dt = new Date(`${s}${suffix}`);
    return Number.isNaN(dt.getTime()) ? null : dt.getTime();
  }
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

/**
 * Idempotently upsert a `<!-- agent-memory:begin --> ... <!-- agent-memory:end -->`
 * block into a markdown file without disturbing Magpie or user-authored sections.
 */
export function upsertMarkerBlock(existingText, innerBody) {
  const trimmedBody = stripMemoryMarkers(innerBody).trim();
  const block = trimmedBody
    ? `${MARKER_BEGIN}\n${trimmedBody}\n${MARKER_END}`
    : "";

  const src = String(existingText ?? "");
  const beginMatch = MEMORY_MARKER_BEGIN_RE.exec(src);
  if (beginMatch) {
    const startIdx = beginMatch.index;
    const beginEnd = startIdx + beginMatch[0].length;
    let lastEndMatch = null;
    for (const m of src.matchAll(MEMORY_MARKER_END_RE)) {
      if (m.index >= beginEnd) {
        lastEndMatch = m;
      }
    }
    if (!lastEndMatch) {
      throw new Error(
        `Unmatched marker block: found ${MARKER_BEGIN} without a following ${MARKER_END}`,
      );
    }
    const before = src.slice(0, startIdx).trimEnd();
    const after = src.slice(lastEndMatch.index + lastEndMatch[0].length).trimStart();
    const parts = [before, block, after].filter(Boolean);
    return parts.length > 0 ? `${parts.join("\n\n")}\n` : "";
  }

  if (!block) {
    return src;
  }
  const base = src.trimEnd();
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export function makeTempDir(prefix = "agent-memory-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export {
  canonicalSessionKey,
  isNoiseSession,
  isSyntheticUserMessage,
  stripMemoryMarkers,
  stripPrivateTags,
  stripSystemWrappers,
} from "./message-clean.mjs";

export {
  buildSafeFtsQuery,
  escapeSqlLike,
  extractFocusedSnippet,
  extractQueryTerms,
  formatFtsTerms,
  hasSymbolBearingTerms,
  hasSymbolToken,
  isLowInformationQuery,
  isStopwordOnlyQuery,
  segmentForFts,
} from "./text-search.mjs";
