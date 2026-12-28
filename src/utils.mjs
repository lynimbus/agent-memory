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

function isProcessAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    if (err?.code === "EPERM") return true;
    return null;
  }
}

function formatLockAge(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function readLockMetadata(lockPath) {
  const st = fs.statSync(lockPath);
  const raw = fs.readFileSync(lockPath, "utf8");
  let meta = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") meta = parsed;
  } catch {
    meta = null;
  }
  const pid = Number.isInteger(meta?.pid) && meta.pid > 0 ? meta.pid : null;
  const now = Date.now();
  const mtimeAgeMs = Math.max(0, now - st.mtimeMs);
  const parsedAtMs = typeof meta?.at === "string" ? Date.parse(meta.at) : Number.NaN;
  const atAgeMs = Number.isFinite(parsedAtMs) ? Math.max(0, now - parsedAtMs) : null;
  return {
    pid,
    ageMs: atAgeMs ?? mtimeAgeMs,
    mtimeAgeMs,
    atAgeMs,
  };
}

export function inspectLockFile(lockPath, { staleMs = 15 * 60_000, killFn = process.kill } = {}) {
  if (!lockPath || !fs.existsSync(lockPath)) {
    return {
      exists: false,
      path: lockPath,
      pid: null,
      alive: null,
      ageMs: null,
      formattedAge: null,
      isStale: false,
      unreadable: false,
      error: null,
    };
  }
  try {
    const info = readLockMetadata(lockPath);
    const alive = info.pid !== null ? isProcessAlive(info.pid, killFn) : null;
    const isStaleByAge =
      info.mtimeAgeMs > staleMs || (info.atAgeMs !== null && info.atAgeMs > staleMs);
    const isStale = alive === false || isStaleByAge;
    return {
      exists: true,
      path: lockPath,
      pid: info.pid,
      alive,
      ageMs: info.ageMs,
      formattedAge: formatLockAge(info.ageMs),
      isStale,
      unreadable: false,
      error: null,
    };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        exists: false,
        path: lockPath,
        pid: null,
        alive: null,
        ageMs: null,
        formattedAge: null,
        isStale: false,
        unreadable: false,
        error: null,
      };
    }
    return {
      exists: true,
      path: lockPath,
      pid: null,
      alive: null,
      ageMs: null,
      formattedAge: null,
      isStale: false,
      unreadable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function reclaimStaleLock(lockPath) {
  const reclaimPath = `${lockPath}.reclaim.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.renameSync(lockPath, reclaimPath);
  } catch (err) {
    if (err?.code === "ENOENT") return true;
    return false;
  }
  try {
    fs.unlinkSync(reclaimPath);
  } catch {}
  return true;
}

export async function withLock(
  lockPath,
  fn,
  { enabled = true, staleMs = 15 * 60_000, killFn = process.kill } = {},
) {
  if (!enabled) return await fn();
  const lockDir = path.dirname(lockPath);
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  safeChmodSync(lockDir, 0o700);
  let fd = null;
  let lastMeta = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      safeChmodSync(lockPath, 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let info;
      try {
        info = readLockMetadata(lockPath);
      } catch (readErr) {
        if (readErr?.code === "ENOENT") continue;
        throw readErr;
      }
      lastMeta = info;
      const alive = info.pid !== null ? isProcessAlive(info.pid, killFn) : null;
      const isStaleByAge =
        info.mtimeAgeMs > staleMs || (info.atAgeMs !== null && info.atAgeMs > staleMs);
      if (alive === false || isStaleByAge) {
        if (reclaimStaleLock(lockPath)) {
          continue;
        }
      }
      const holderPart = info.pid !== null ? `by PID ${info.pid} ` : "";
      const agePart = `for ${formatLockAge(info.ageMs)}`;
      throw new Error(`agent-memory lock is held ${holderPart}(${agePart}): ${lockPath}`);
    }
  }
  if (fd === null) {
    const holderPart = lastMeta?.pid ? `by PID ${lastMeta.pid} ` : "";
    const agePart = lastMeta ? ` (${formatLockAge(lastMeta.ageMs)})` : "";
    throw new Error(`agent-memory lock is held ${holderPart}${agePart}: ${lockPath}`.replace(/\s+/g, " "));
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export function redactSecret(text, secret) {
  let out = String(text ?? "");
  if (!secret || typeof secret !== "string") return out;
  const trimmed = secret.trim();
  if (!trimmed) return out;

  const variants = new Set([trimmed]);
  try {
    const encoded = encodeURIComponent(trimmed);
    if (encoded && encoded !== trimmed) {
      variants.add(encoded);
      const lowerHex = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerHex !== encoded) {
        variants.add(lowerHex);
      }
    }
  } catch {
    // Ignore URIError on malformed UTF-16 surrogate pairs
  }

  const ordered = [...variants].sort((a, b) => b.length - a.length);
  for (const variant of ordered) {
    out = out.replaceAll(variant, "[REDACTED]");
  }
  return out;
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
 * Inspect a text document for `<!-- agent-memory:begin --> ... <!-- agent-memory:end -->`
 * markers using the canonical marker regexes.
 *
 * Returns `{ status, beginIndex, beginEnd, endIndex, endEnd }` where `status` is one of:
 *   - "missing": neither begin nor end marker is present
 *   - "stray_end": end marker exists without a begin marker
 *   - "unmatched_begin": begin marker exists without any end marker
 *   - "reversed": both markers exist, but no end marker follows the begin marker
 *   - "valid": begin marker is followed by at least one end marker (endIndex/endEnd point
 *     to the last end marker following beginEnd)
 */
export function inspectMarkerBlock(text) {
  const src = String(text ?? "");
  const beginMatch = MEMORY_MARKER_BEGIN_RE.exec(src);
  const endMatches = Array.from(src.matchAll(MEMORY_MARKER_END_RE));

  if (!beginMatch && endMatches.length === 0) {
    return { status: "missing", beginIndex: -1, beginEnd: -1, endIndex: -1, endEnd: -1 };
  }
  if (!beginMatch && endMatches.length > 0) {
    const firstEnd = endMatches[0];
    return {
      status: "stray_end",
      beginIndex: -1,
      beginEnd: -1,
      endIndex: firstEnd.index,
      endEnd: firstEnd.index + firstEnd[0].length,
    };
  }

  const beginIndex = beginMatch.index;
  const beginEnd = beginIndex + beginMatch[0].length;
  if (endMatches.length === 0) {
    return { status: "unmatched_begin", beginIndex, beginEnd, endIndex: -1, endEnd: -1 };
  }

  let lastEndMatch = null;
  for (const m of endMatches) {
    if (m.index >= beginEnd) {
      lastEndMatch = m;
    }
  }
  if (!lastEndMatch) {
    const firstEnd = endMatches[0];
    return {
      status: "reversed",
      beginIndex,
      beginEnd,
      endIndex: firstEnd.index,
      endEnd: firstEnd.index + firstEnd[0].length,
    };
  }
  return {
    status: "valid",
    beginIndex,
    beginEnd,
    endIndex: lastEndMatch.index,
    endEnd: lastEndMatch.index + lastEndMatch[0].length,
  };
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
  const inspection = inspectMarkerBlock(src);
  if (inspection.status === "unmatched_begin" || inspection.status === "reversed") {
    throw new Error(
      `Unmatched marker block: found ${MARKER_BEGIN} without a following ${MARKER_END}`,
    );
  }
  if (inspection.status === "valid") {
    const before = src.slice(0, inspection.beginIndex).trimEnd();
    const after = src.slice(inspection.endEnd).trimStart();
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
  isDispatchTemplateMessage,
  isNoiseSession,
  isSyntheticUserMessage,
  sanitizeSingleLine,
  stripMemoryMarkers,
  stripPrivateTags,
  stripSystemWrappers,
} from "./message-clean.mjs";

export {
  buildSafeFtsQuery,
  escapeSqlLike,
  extractFocusedSnippet,
  extractFtsSubTokens,
  extractQueryTerms,
  formatFtsTerms,
  hasSymbolBearingTerms,
  hasSymbolToken,
  isLowInformationQuery,
  isStopwordOnlyQuery,
  segmentForFts,
} from "./text-search.mjs";
