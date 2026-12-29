/**
 * Bounded structured JSONL diagnostic logger and compact last-run state store.
 *
 * Design constraints:
 * - Zero external dependencies (Node built-ins + src/utils.mjs).
 * - Never writes diagnostic messages to process.stdout (safe for stdio MCP).
 * - Enforces private owner-only permissions (0o700 dirs, 0o600 files).
 * - Redacts API keys, tokens, and raw conversation payloads.
 * - Degrades safely on I/O failures (read-only fs, disk full) without crashing callers.
 */

import fs from "node:fs";
import path from "node:path";

import { atomicWriteText, redactSecret, safeChmodSync, truncateText } from "./utils.mjs";

export const DEFAULT_LOG_MAX_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_LOG_MAX_FILES = 3;
export const VALID_LOG_LEVELS = Object.freeze(["info", "warn", "error"]);

const RESERVED_LOG_KEYS = new Set(["ts", "level", "component", "event", "message"]);
const SENSITIVE_META_KEY_RE = /(?:api[_-]?key|token|secret|authorization|password|cookie|credential)/i;
const PAYLOAD_META_KEY_RE = /^(?:messages|prompt|conversation|rawPayload|rawBody|turns|content|text|body|payload)$/i;

const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}\b/gi;
const KNOWN_TOKEN_RE =
  /\b(?:sk-ant-[A-Za-z0-9_\-]{12,}|sk-[A-Za-z0-9_\-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_\-]{20,}|xox[baprs]-[A-Za-z0-9\-]{10,})\b/g;
const INLINE_SECRET_RE =
  /((?:api[_-]?key|token|secret|authorization|password)\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi;

function collectKnownSecrets(cfg) {
  const secrets = [];
  const candidates = [
    cfg?.apiKey,
    cfg?.dreaming?.apiKey,
    cfg?.recommender?.apiKey,
    process.env.AGENT_MEMORY_API_KEY,
    process.env.OPENAI_API_KEY,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length >= 4) {
      secrets.push(val.trim());
    }
  }
  return secrets;
}

export function sanitizeLogString(value, cfg = null, maxChars = 1000) {
  let out = String(value ?? "");
  for (const secret of collectKnownSecrets(cfg)) {
    out = redactSecret(out, secret);
  }
  out = out.replace(BEARER_RE, "$1[REDACTED]");
  out = out.replace(KNOWN_TOKEN_RE, "[REDACTED]");
  out = out.replace(INLINE_SECRET_RE, "$1[REDACTED]");
  return truncateText(out, maxChars);
}

function sanitizeMetaValue(key, value, cfg, depth = 0) {
  if (value === undefined) return undefined;
  if (key && SENSITIVE_META_KEY_RE.test(key)) return "[REDACTED]";
  if (key && PAYLOAD_META_KEY_RE.test(key)) return "[OMITTED]";
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return sanitizeLogString(value, cfg, 500);
  }
  if (value instanceof Error) {
    return sanitizeLogString(value.message || String(value), cfg, 500);
  }
  if (depth >= 2) {
    return sanitizeLogString(String(value), cfg, 200);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeMetaValue("", item, cfg, depth + 1));
  }
  if (typeof value === "object") {
    const clean = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= 20) break;
      const sanitized = sanitizeMetaValue(k, v, cfg, depth + 1);
      if (sanitized !== undefined) {
        clean[k] = sanitized;
        count += 1;
      }
    }
    return clean;
  }
  return sanitizeLogString(String(value), cfg, 200);
}

function resolveLogTarget(cfg) {
  const logPath =
    typeof cfg?.logPath === "string" && cfg.logPath.trim()
      ? cfg.logPath
      : typeof cfg?.dataDir === "string" && cfg.dataDir.trim()
        ? path.join(cfg.dataDir, "logs", "agent-memory.jsonl")
        : null;
  if (!logPath) return null;
  const maxBytesRaw = Number(cfg?.logging?.maxBytes);
  const maxBytes = Number.isFinite(maxBytesRaw) && maxBytesRaw > 0 ? Math.floor(maxBytesRaw) : DEFAULT_LOG_MAX_BYTES;
  const maxFilesRaw = Number(cfg?.logging?.maxFiles);
  const maxFiles = Number.isFinite(maxFilesRaw) && maxFilesRaw >= 0 ? Math.floor(maxFilesRaw) : DEFAULT_LOG_MAX_FILES;
  return { logPath, logsDir: path.dirname(logPath), maxBytes, maxFiles };
}

function resolveStatePath(cfg) {
  if (typeof cfg?.statePath === "string" && cfg.statePath.trim()) {
    return cfg.statePath;
  }
  if (typeof cfg?.dataDir === "string" && cfg.dataDir.trim()) {
    return path.join(cfg.dataDir, "state.json");
  }
  return null;
}

function cleanupExtraRotatedFiles(logPath, maxFiles) {
  const dir = path.dirname(logPath);
  const base = path.basename(logPath);
  const prefix = `${base}.`;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    const idx = Number(suffix);
    if (idx > maxFiles) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        // Ignore cleanup failures
      }
    }
  }
}

export function rotateLogIfNeeded(logPath, nextBytes, { maxBytes = DEFAULT_LOG_MAX_BYTES, maxFiles = DEFAULT_LOG_MAX_FILES } = {}) {
  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
  if (stat.size <= 0 || stat.size + nextBytes <= maxBytes) {
    return false;
  }

  if (maxFiles <= 0) {
    try {
      fs.unlinkSync(logPath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    cleanupExtraRotatedFiles(logPath, 0);
    return true;
  }

  // Delete oldest archive if it exists, then shift .N-1 -> .N ... .1 -> .2, current -> .1
  const oldestPath = `${logPath}.${maxFiles}`;
  try {
    fs.unlinkSync(oldestPath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    const src = `${logPath}.${i}`;
    const dst = `${logPath}.${i + 1}`;
    if (fs.existsSync(src)) {
      fs.renameSync(src, dst);
      safeChmodSync(dst, 0o600);
    }
  }

  const firstRotated = `${logPath}.1`;
  fs.renameSync(logPath, firstRotated);
  safeChmodSync(firstRotated, 0o600);
  cleanupExtraRotatedFiles(logPath, maxFiles);
  return true;
}

export function normalizeLogLevel(level, fallback = "info") {
  if (typeof level !== "string") return fallback;
  const norm = level.trim().toLowerCase();
  return VALID_LOG_LEVELS.includes(norm) ? norm : fallback;
}

export function appendLogEntry(
  cfg,
  { level = "info", component = "cli", event = "log", message = "", meta = null, ts = null } = {},
) {
  const target = resolveLogTarget(cfg);
  if (!target) return false;
  try {
    const record = {
      ts: typeof ts === "string" && ts.trim() ? ts : new Date().toISOString(),
      level: normalizeLogLevel(level, "info"),
      component: sanitizeLogString(component || "cli", cfg, 80) || "cli",
      event: sanitizeLogString(event || "log", cfg, 120) || "log",
      message: sanitizeLogString(message, cfg, 1000),
    };

    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      for (const [key, val] of Object.entries(meta)) {
        if (!key || RESERVED_LOG_KEYS.has(key)) continue;
        const cleanVal = sanitizeMetaValue(key, val, cfg, 0);
        if (cleanVal !== undefined) {
          record[key] = cleanVal;
        }
      }
    }

    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");

    fs.mkdirSync(target.logsDir, { recursive: true, mode: 0o700 });
    safeChmodSync(target.logsDir, 0o700);
    rotateLogIfNeeded(target.logPath, lineBytes, {
      maxBytes: target.maxBytes,
      maxFiles: target.maxFiles,
    });
    fs.appendFileSync(target.logPath, line, { encoding: "utf8", mode: 0o600 });
    safeChmodSync(target.logPath, 0o600);
    return true;
  } catch {
    // Logger failures (read-only fs, disk full, permission errors) must never crash callers.
    return false;
  }
}

export function createLogger(cfg, component) {
  return {
    info(event, message, meta = null) {
      return appendLogEntry(cfg, { level: "info", component, event, message, meta });
    },
    warn(event, message, meta = null) {
      return appendLogEntry(cfg, { level: "warn", component, event, message, meta });
    },
    error(event, message, meta = null) {
      return appendLogEntry(cfg, { level: "error", component, event, message, meta });
    },
  };
}

export function readLastRuns(cfg) {
  const statePath = resolveStatePath(cfg);
  if (!statePath || !fs.existsSync(statePath)) return {};
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.lastRuns && typeof parsed.lastRuns === "object" && !Array.isArray(parsed.lastRuns)) {
        return parsed.lastRuns;
      }
    }
    return {};
  } catch {
    return {};
  }
}

export function recordLastRun(
  cfg,
  command,
  { status = "ok", durationMs = 0, error = null, ts = null } = {},
) {
  const statePath = resolveStatePath(cfg);
  if (!statePath || !command) return null;
  try {
    let state = {};
    if (fs.existsSync(statePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          state = parsed;
        }
      } catch {
        state = {};
      }
    }

    const existingLastRuns =
      state.lastRuns && typeof state.lastRuns === "object" && !Array.isArray(state.lastRuns)
        ? { ...state.lastRuns }
        : {};

    const normalizedStatus = status === "degraded" || status === "error" ? status : "ok";
    const entry = {
      ts: typeof ts === "string" && ts.trim() ? ts : new Date().toISOString(),
      status: normalizedStatus,
      durationMs: Number.isFinite(Number(durationMs)) ? Math.max(0, Math.round(Number(durationMs))) : 0,
      error: error ? sanitizeLogString(error instanceof Error ? error.message : String(error), cfg, 500) : null,
    };

    existingLastRuns[command] = entry;
    state.lastRuns = existingLastRuns;

    atomicWriteText(statePath, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    });
    return entry;
  } catch {
    // State persistence failures must never crash CLI commands.
    return null;
  }
}

function matchesLogFilter(entry, { level = null, component = null } = {}) {
  if (!entry || typeof entry !== "object") return false;
  if (level && String(entry.level || "").toLowerCase() !== level) return false;
  if (component && String(entry.component || "").toLowerCase() !== component) return false;
  return true;
}

function listChronologicalLogFiles(logPath) {
  const dir = path.dirname(logPath);
  const base = path.basename(logPath);
  const prefix = `${base}.`;
  const rotated = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (!/^\d+$/.test(suffix)) continue;
      rotated.push({ idx: Number(suffix), fullPath: path.join(dir, name) });
    }
  } catch {
    // Directory may not exist yet
  }
  rotated.sort((a, b) => b.idx - a.idx); // oldest (.N) -> newest (.1)
  const files = rotated.map((r) => r.fullPath);
  if (fs.existsSync(logPath)) {
    files.push(logPath);
  }
  return files;
}

function parseJsonlChunk(rawText, filters) {
  const matched = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (matchesLogFilter(parsed, filters)) {
        matched.push(parsed);
      }
    } catch {
      // Skip malformed JSONL lines gracefully
    }
  }
  return matched;
}

export function readLogEntries(cfg, { tail = 50, level = null, component = null } = {}) {
  const target = resolveLogTarget(cfg);
  const logPath = target?.logPath ?? null;
  const normLevel = level ? normalizeLogLevel(level, null) : null;
  const normComponent = typeof component === "string" && component.trim() ? component.trim().toLowerCase() : null;
  const limit = Number.isInteger(tail) && tail > 0 ? tail : 50;

  if (!logPath) {
    return { logPath: null, exists: false, count: 0, entries: [] };
  }

  const files = listChronologicalLogFiles(logPath);
  if (files.length === 0) {
    return { logPath, exists: false, count: 0, entries: [] };
  }

  const allMatched = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(file, "utf8");
      allMatched.push(...parseJsonlChunk(raw, { level: normLevel, component: normComponent }));
    } catch {
      // Ignore unreadable/rotated-away files
    }
  }

  const entries = allMatched.length > limit ? allMatched.slice(-limit) : allMatched;
  return {
    logPath,
    exists: fs.existsSync(logPath) || files.length > 0,
    count: entries.length,
    entries,
  };
}

export function followLogEntries(
  cfg,
  { tail = 50, level = null, component = null, onEntry, signal = null, pollIntervalMs = 150 } = {},
) {
  const target = resolveLogTarget(cfg);
  const logPath = target?.logPath ?? null;
  const normLevel = level ? normalizeLogLevel(level, null) : null;
  const normComponent = typeof component === "string" && component.trim() ? component.trim().toLowerCase() : null;
  const filters = { level: normLevel, component: normComponent };

  const initial = readLogEntries(cfg, { tail, level: normLevel, component: normComponent });
  for (const entry of initial.entries) {
    onEntry(entry);
  }

  if (!logPath) {
    return Promise.resolve();
  }

  let offset = 0;
  let lastIno = null;
  let remainder = "";

  try {
    const st = fs.statSync(logPath);
    offset = st.size;
    lastIno = st.ino;
  } catch {
    offset = 0;
    lastIno = null;
  }

  const drainNewBytes = () => {
    let st;
    try {
      st = fs.statSync(logPath);
    } catch {
      offset = 0;
      lastIno = null;
      remainder = "";
      return;
    }

    if ((lastIno !== null && st.ino !== lastIno) || st.size < offset) {
      // File was rotated or truncated
      offset = 0;
      remainder = "";
    }
    lastIno = st.ino;

    if (st.size <= offset) return;
    const bytesToRead = st.size - offset;
    let fd = null;
    try {
      fd = fs.openSync(logPath, "r");
      const buf = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
      offset += bytesRead;
      const chunk = remainder + buf.toString("utf8", 0, bytesRead);
      const lines = chunk.split(/\r?\n/);
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (matchesLogFilter(parsed, filters)) {
            onEntry(parsed);
          }
        } catch {
          // Ignore malformed lines
        }
      }
    } catch {
      // Ignore transient read errors during rotation
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  };

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }

    const timer = setInterval(drainNewBytes, Math.max(25, pollIntervalMs));
    let watcher = null;
    try {
      if (fs.existsSync(target.logsDir)) {
        watcher = fs.watch(target.logsDir, () => drainNewBytes());
        watcher.on("error", () => {});
      }
    } catch {
      watcher = null;
    }

    const cleanup = () => {
      clearInterval(timer);
      if (watcher) {
        try {
          watcher.close();
        } catch {}
      }
      resolve();
    };

    if (signal) {
      signal.addEventListener("abort", cleanup, { once: true });
    }
  });
}

export function formatLogEntryLine(entry) {
  if (!entry || typeof entry !== "object") return String(entry ?? "");
  const ts = entry.ts || "";
  const level = String(entry.level || "info").toUpperCase().padEnd(5);
  const component = entry.component || "unknown";
  const event = entry.event || "log";
  const message = entry.message || "";

  const extraPairs = [];
  for (const [k, v] of Object.entries(entry)) {
    if (RESERVED_LOG_KEYS.has(k) || v === undefined || v === null) continue;
    const formatted = typeof v === "object" ? JSON.stringify(v) : String(v);
    extraPairs.push(`${k}=${formatted}`);
  }
  const extraSuffix = extraPairs.length > 0 ? ` (${extraPairs.join(", ")})` : "";
  return `${ts} [${level.trim()}] ${component} ${event}: ${message}${extraSuffix}`;
}
