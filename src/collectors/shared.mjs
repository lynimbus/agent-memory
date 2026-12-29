/**
 * Shared collector infrastructure:
 *   - Error sampling and formatting
 *   - Selective L2 tool_result formatting
 *   - SQLite DB / -wal stat fingerprinting
 *   - Generic project/text extraction
 *   - Unified incremental JSONL scanning and cursor orchestration
 */

import fs from "node:fs";
import path from "node:path";

import { compileProjectMatcher, isEnabled, normalizeProjectPath } from "../config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb } from "../store.mjs";
import { sanitizeSingleLine, stripSystemWrappers } from "../utils.mjs";

export const MAX_ERROR_SAMPLES = 10;

export const TOOL_RESULT_MAX_BYTES = 1800;
const TOOL_RESULT_COMPACT_MAX_CHARS = 600;
const TOOL_RESULT_NONZERO_EXIT_RE =
  /(?:exited with (?:status|code)\s*[:=]?\s*[1-9]\d*|exit(?:_code| status| code)\s*[:=]?\s*[1-9]\d*|returncode\s*[:=]\s*[1-9]\d*)/i;
const TOOL_RESULT_ERROR_SIGNAL_RE =
  /(?:\b(?:error|err!|exception|traceback|failed|failure|fatal|panic|segfault|enoent|eacces|econnrefused|etimedout|syntaxerror|typeerror|referenceerror|assertionerror|permission denied|command not found|segmentation fault|oom[- ]killed|out of memory|conflict|aborted)\b|报错|失败|异常|超时|权限不足|未找到)/i;
const TOOL_RESULT_KEY_OUTPUT_RE =
  /(?:\b(?:passed|pass|ok|succeeded|built|compiled|deployed|committed|pushed|merged|created|deleted|saved|wrote|installed|upgraded|reverted)\b|\b\d+\s+tests?\b|\bexit(?: code| status)?\s*[:=]?\s*0\b)/i;

export const GENERIC_PROJECT_KEYS = [
  "cwd",
  "project_path",
  "projectPath",
  "project",
  "workspace_root",
  "workspace_path",
  "workspacePath",
  "workspace",
  "working_directory",
  "workingDirectory",
];

export function pushErrorSample(samples, entry) {
  if (samples.length < MAX_ERROR_SAMPLES) {
    samples.push(entry);
  }
}

export function formatErrorMessage(err, fallback = "Unknown error") {
  return err instanceof Error ? err.message : String(err || fallback);
}

export function extractToolResultRawText(raw) {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        parts.push(item);
      } else if (item && typeof item === "object" && typeof item.text === "string" && item.text.trim()) {
        parts.push(item.text);
      }
    }
    return parts.join("\n");
  }
  if (typeof raw === "object") {
    const parts = [];
    for (const key of ["error", "stderr", "stdout", "output", "result", "message", "text", "content"]) {
      const val = raw[key];
      if (val === undefined || val === null) continue;
      const str = typeof val === "string" ? val : extractToolResultRawText(val);
      if (str && str.trim()) {
        parts.push(key === "stderr" || key === "error" ? `[${key}] ${str.trim()}` : str.trim());
      }
    }
    if (parts.length > 0) return parts.join("\n");
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  return String(raw);
}

export function extractExplicitExitCode(obj) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of ["exitCode", "exit_code", "statusCode", "status_code", "returncode", "return_code"]) {
    const val = obj[key];
    if (typeof val === "number" && Number.isInteger(val)) return val;
    if (typeof val === "string" && /^-?\d+$/.test(val.trim())) return Number(val.trim());
  }
  return null;
}

function truncateUtf8HeadTail(text, maxBytes, { preferTail = false } = {}) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const marker = "\n… (truncated)\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes + 32) {
    return buf.subarray(0, Math.max(0, maxBytes)).toString("utf8").replace(/\uFFFD+$/, "");
  }
  const usable = maxBytes - markerBytes;
  if (!preferTail) {
    return `${buf.subarray(0, usable).toString("utf8").replace(/\uFFFD+$/, "").trimEnd()}\n… (truncated)`;
  }
  const headBytes = Math.floor(usable * 0.4);
  const tailBytes = usable - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8").replace(/\uFFFD+$/, "").trimEnd();
  const tail = buf.subarray(buf.length - tailBytes).toString("utf8").replace(/^\uFFFD+/, "").trimStart();
  return `${head}${marker}${tail}`;
}

/**
 * Selectively format a tool_result for L2-only storage (`role = "tool"`).
 * - Always captures failures/errors (explicit isError, non-zero exit code, or error/traceback signals)
 *   and compact key command outputs.
 * - Skips verbose routine successful outputs to protect SQLite size and FTS5 ranking.
 * - Strictly bounds output to `maxBytes` UTF-8 bytes (default 1800, within 1.5~2KB).
 */
export function formatToolResultForL2(
  rawResult,
  {
    toolName = null,
    isError = false,
    exitCode = null,
    source = "unknown",
    maxBytes = TOOL_RESULT_MAX_BYTES,
    stripPrivateTags: shouldStripPrivate = true,
  } = {},
) {
  const rawText = extractToolResultRawText(rawResult);
  const cleanText = stripSystemWrappers(rawText, {
    source,
    role: "tool",
    stripPrivateTags: shouldStripPrivate,
  });
  const hasNonZeroExit = typeof exitCode === "number" && Number.isFinite(exitCode) && exitCode !== 0;
  const matchesNonZeroExit = cleanText ? TOOL_RESULT_NONZERO_EXIT_RE.test(cleanText) : false;
  const matchesErrorSignal = cleanText ? TOOL_RESULT_ERROR_SIGNAL_RE.test(cleanText) : false;
  const isFailure = Boolean(isError || hasNonZeroExit || matchesNonZeroExit || matchesErrorSignal);

  if (!cleanText && !isError && !hasNonZeroExit) return null;

  const isKeyCompact =
    !isFailure &&
    cleanText.length <= TOOL_RESULT_COMPACT_MAX_CHARS &&
    TOOL_RESULT_KEY_OUTPUT_RE.test(cleanText);

  if (!isFailure && !isKeyCompact) return null;

  const label = toolName ? sanitizeSingleLine(String(toolName)).slice(0, 64) : "";
  const tagKind = isFailure ? "tool_result:error" : "tool_result";
  const exitSuffix = hasNonZeroExit ? ` exit=${exitCode}` : "";
  const header = `[${tagKind}${label ? `:${label}` : ""}${exitSuffix}]`;
  const safeMaxBytes = Math.max(256, Math.min(2048, Number(maxBytes) || TOOL_RESULT_MAX_BYTES));
  const headerBytes = Buffer.byteLength(`${header} `, "utf8");
  const bodyBudget = Math.max(128, safeMaxBytes - headerBytes);
  const body = cleanText
    ? truncateUtf8HeadTail(cleanText, bodyBudget, { preferTail: isFailure })
    : "(empty error output)";
  return `${header} ${body}`.trim();
}

export function statFingerprint(filePath, { optional = false } = {}) {
  try {
    const stat = fs.statSync(filePath);
    return {
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch (err) {
    if (optional && (err?.code === "ENOENT" || err?.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

export function readDbFingerprints(dbPath) {
  const resolved = fs.realpathSync(dbPath);
  const dbStat = statFingerprint(resolved);
  const walStat = statFingerprint(`${resolved}-wal`, { optional: true });
  return { resolved, dbStat, walStat };
}

export function isValidStatFingerprint(fp) {
  return Boolean(
    fp &&
      typeof fp === "object" &&
      typeof fp.ino === "number" &&
      Number.isFinite(fp.ino) &&
      typeof fp.size === "number" &&
      Number.isFinite(fp.size) &&
      typeof fp.mtimeMs === "number" &&
      Number.isFinite(fp.mtimeMs),
  );
}

export function sameStatFingerprint(a, b) {
  if (a === null && b === null) return true;
  if (!isValidStatFingerprint(a) || !isValidStatFingerprint(b)) return false;
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function extractProjectFromContainers(containers, keys = GENERIC_PROJECT_KEYS) {
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    for (const key of keys) {
      const raw = container[key];
      if (typeof raw !== "string" || !raw.trim()) continue;
      const normalized = normalizeProjectPath(raw);
      if (normalized) return normalized;
    }
  }
  return null;
}

export function extractTextBlocks(content, { includeToolUse = true } = {}) {
  const parts = [];
  if (typeof content === "string") {
    if (content.trim()) parts.push(content);
    return parts;
  }
  if (!Array.isArray(content)) return parts;
  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const itemType = item.type;
    if (itemType === "thinking" || itemType === "tool_result") continue;
    if (
      (itemType === "text" || itemType === "input_text" || itemType === "output_text" || !itemType) &&
      typeof item.text === "string" &&
      item.text.trim()
    ) {
      parts.push(item.text);
    } else if (includeToolUse && itemType === "tool_use" && item.name) {
      const argStr = item.input ? JSON.stringify(item.input).slice(0, 300) : "";
      parts.push(`[tool:${item.name}] ${argStr}`.trim());
    }
  }
  return parts;
}

export function readRangeSync(filePath, startOffset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, "r");
  try {
    let totalRead = 0;
    while (totalRead < length) {
      const n = fs.readSync(fd, buf, totalRead, length - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    fs.closeSync(fd);
  }
}

export function listJsonlFilesRecursive(rootDir, { errorSamples = [], ioErrorsRef = { count: 0 } } = {}) {
  const files = [];
  const visitedDirs = new Set();

  const walk = (dir) => {
    let realDir;
    try {
      realDir = fs.realpathSync(dir);
    } catch (err) {
      ioErrorsRef.count += 1;
      pushErrorSample(errorSamples, {
        type: "io_error",
        op: "realpath",
        path: dir,
        error: formatErrorMessage(err, "realpathSync failed"),
      });
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      ioErrorsRef.count += 1;
      pushErrorSample(errorSamples, {
        type: "io_error",
        op: "readdir",
        path: dir,
        error: formatErrorMessage(err, "readdirSync failed"),
      });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(fullPath);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        files.push(fullPath);
      } else if (ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(fullPath);
          if (st.isDirectory()) walk(fullPath);
          else if (st.isFile() && ent.name.endsWith(".jsonl")) files.push(fullPath);
        } catch (err) {
          ioErrorsRef.count += 1;
          pushErrorSample(errorSamples, {
            type: "io_error",
            op: "stat",
            path: fullPath,
            error: formatErrorMessage(err, "statSync failed"),
          });
        }
      }
    }
  };

  walk(rootDir);
  return files;
}

export function discoverRecursiveJsonlFiles(rootDir, { errorSamples, ioErrorsRef }) {
  return listJsonlFilesRecursive(rootDir, { errorSamples, ioErrorsRef }).map((filePath) => ({
    stateKey: path.relative(rootDir, filePath).replace(/\\/g, "/"),
    filePath,
  }));
}

export function scanIncrementalJsonlChunk(chunk, startOffset, onObject, onParseError) {
  if (!chunk || chunk.length === 0) return startOffset;

  let nextOffset = startOffset;
  const parseTrailingSlice = (slice) => {
    if (!slice || slice.length === 0) return;
    const trimmed = slice.toString("utf8").trim();
    if (!trimmed) return;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") {
        onObject(obj);
        nextOffset = startOffset + chunk.length;
      }
    } catch {
      // Incomplete trailing JSON line; leave offset unadvanced until more bytes arrive.
    }
  };

  const lastNewlineIdx = chunk.lastIndexOf(0x0a);
  if (lastNewlineIdx !== -1) {
    const completeText = chunk.subarray(0, lastNewlineIdx + 1).toString("utf8");
    nextOffset = startOffset + lastNewlineIdx + 1;
    const lines = completeText.split(/\r?\n/);
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx];
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch (err) {
        onParseError(err, lineIdx);
        continue;
      }
      onObject(obj);
    }
    if (lastNewlineIdx + 1 < chunk.length) {
      parseTrailingSlice(chunk.subarray(lastNewlineIdx + 1));
    }
    return nextOffset;
  }

  parseTrailingSlice(chunk);
  return nextOffset;
}

function readIncrementalChunk(file, prev, { full, errorSamples, ioErrorsRef }) {
  const extraErr = file.extraErrorFields || {};
  let stat;
  try {
    stat = fs.statSync(file.filePath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    ioErrorsRef.count += 1;
    pushErrorSample(errorSamples, {
      type: "io_error",
      op: "stat",
      ...extraErr,
      path: file.filePath,
      error: formatErrorMessage(err, "statSync failed"),
    });
    return null;
  }

  const hasValidPrevOffset =
    !full &&
    prev &&
    typeof prev.offset === "number" &&
    Number.isFinite(prev.offset) &&
    prev.offset >= 0;

  if (
    hasValidPrevOffset &&
    prev.offset === stat.size &&
    prev.ino === stat.ino &&
    prev.size === stat.size &&
    prev.mtimeMs === stat.mtimeMs
  ) {
    return null;
  }

  const canResume = hasValidPrevOffset && prev.ino === stat.ino && stat.size >= prev.offset;
  const startOffset = canResume ? prev.offset : 0;
  try {
    const chunk = readRangeSync(file.filePath, startOffset, stat.size - startOffset);
    return { stat, chunk, startOffset, isResumed: canResume && startOffset > 0 };
  } catch (err) {
    ioErrorsRef.count += 1;
    pushErrorSample(errorSamples, {
      type: "io_error",
      op: "read",
      ...extraErr,
      path: file.filePath,
      offset: startOffset,
      error: formatErrorMessage(err, "readRangeSync failed"),
    });
    return null;
  }
}

function scanSingleJsonlFile(
  file,
  prev,
  {
    full,
    shouldStripPrivate,
    isExcluded,
    createFileContext,
    processRecord,
    onParseError,
    buildSession,
    buildCursorExtra,
    pendingSessions,
    pendingMessages,
    errorSamples,
    ioErrorsRef,
    parseErrorsRef,
  },
) {
  const readRes = readIncrementalChunk(file, prev, { full, errorSamples, ioErrorsRef });
  if (!readRes) return null;

  const { stat, chunk, startOffset, isResumed } = readRes;
  const extraErr = file.extraErrorFields || {};
  const ctx = createFileContext({ file, prev, isResumed });
  const state = {
    ctx,
    messages: [],
    firstTitle: isResumed && typeof prev.firstTitle === "string" ? prev.firstTitle : "",
    firstTs:
      isResumed &&
      prev.firstTs &&
      typeof prev.firstTs.iso === "string" &&
      typeof prev.firstTs.ms === "number"
        ? prev.firstTs
        : null,
    lastTs: null,
    project: isResumed ? (normalizeProjectPath(prev.project) || null) : null,
    shouldStripPrivate,
  };

  const nextOffset = scanIncrementalJsonlChunk(
    chunk,
    startOffset,
    (obj) => {
      const parsedMsgs = processRecord(obj, state);
      if (!parsedMsgs || parsedMsgs.length === 0) return;
      for (const msg of parsedMsgs) {
        if (!state.firstTs) state.firstTs = { iso: msg.created_at, ms: msg.created_at_ms };
        state.lastTs = { iso: msg.created_at, ms: msg.created_at_ms };
        if (!state.firstTitle && msg.role === "user") {
          state.firstTitle = sanitizeSingleLine(msg.content).slice(0, 90);
        }
        state.messages.push(msg);
      }
    },
    (err, lineIdx) => {
      if (onParseError) onParseError(ctx);
      parseErrorsRef.count += 1;
      pushErrorSample(errorSamples, {
        type: "parse_error",
        ...extraErr,
        path: file.filePath,
        lineIndex: lineIdx,
        error: formatErrorMessage(err, "Invalid JSONL line"),
      });
    },
  );

  if (state.messages.length > 0 && !(state.project && isExcluded(state.project))) {
    pendingSessions.push(buildSession(state));
    for (const msg of state.messages) {
      pendingMessages.push(msg);
    }
  }

  return {
    offset: nextOffset,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ino: stat.ino,
    ...(buildCursorExtra ? buildCursorExtra(ctx) : {}),
    firstTitle: state.firstTitle,
    firstTs: state.firstTs,
    ...(state.project ? { project: state.project } : {}),
  };
}

export function collectIncrementalJsonlSource(
  cfg,
  {
    sourceName,
    dirKey,
    discoverFiles,
    createFileContext,
    processRecord,
    onParseError = null,
    buildSession,
    buildCursorExtra = null,
    full = false,
    ingestBatchFn = ingestBatch,
  },
) {
  const emptyTelemetry = {
    filesScanned: 0,
    sessionsUpserted: 0,
    messagesInserted: 0,
    ioErrors: 0,
    parseErrors: 0,
    errorSamples: [],
  };
  const sourceCfg = cfg.sources?.[sourceName];
  if (!isEnabled(sourceCfg, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...emptyTelemetry };
  }
  const rootDir = sourceCfg?.[dirKey];
  if (!rootDir || !fs.existsSync(rootDir)) {
    return { ok: true, skipped: true, reason: `not found: ${rootDir}`, error: null, ...emptyTelemetry };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);
  const cursorKey = `cursor:${sourceName}`;

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const fileStates = full ? {} : (getMeta(archiveDb, cursorKey) || {});
    const nextFileStates = { ...fileStates };
    const errorSamples = [];
    const ioErrorsRef = { count: 0 };
    const parseErrorsRef = { count: 0 };
    const files = discoverFiles(rootDir, { errorSamples, ioErrorsRef });
    const pendingSessions = [];
    const pendingMessages = [];
    let filesScanned = 0;

    for (const file of files) {
      const nextState = scanSingleJsonlFile(file, fileStates[file.stateKey], {
        full,
        shouldStripPrivate,
        isExcluded,
        createFileContext,
        processRecord,
        onParseError,
        buildSession,
        buildCursorExtra,
        pendingSessions,
        pendingMessages,
        errorSamples,
        ioErrorsRef,
        parseErrorsRef,
      });
      if (nextState) {
        filesScanned += 1;
        nextFileStates[file.stateKey] = nextState;
      }
    }

    const stats =
      pendingSessions.length > 0 || pendingMessages.length > 0
        ? ingestBatchFn(
            archiveDb,
            { sessions: pendingSessions, messages: pendingMessages },
            { stripPrivateTags: shouldStripPrivate, alreadyCleaned: true },
          )
        : { sessionsUpserted: 0, messagesInserted: 0 };

    if (full || filesScanned > 0) {
      setMeta(archiveDb, cursorKey, nextFileStates);
    }

    return {
      ok: true,
      skipped: false,
      error: null,
      filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
      ioErrors: ioErrorsRef.count,
      parseErrors: parseErrorsRef.count,
      errorSamples,
    };
  });
}
