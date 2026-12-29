/**
 * Lossless L2 collectors for:
 *   1. Alma (~/.config/alma/chat_threads.db)
 *   2. Antigravity (~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl)
 *   3. Claude Code (~/.claude/projects/<project>/<session>.jsonl)
 *   4. Codex CLI (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)
 *   5. Cursor (globalStorage/state.vscdb & workspaceStorage/<hash>/state.vscdb)
 * (Obelisk's SQLite DB for Pi/Claude/Codex is optionally federated read-only in store.mjs.)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { compileProjectMatcher, isEnabled, normalizeProjectPath } from "./config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb, withReadonlyDb } from "./store.mjs";
import { sanitizeSingleLine, stripPrivateTags, stripSystemWrappers, toIsoAndMs } from "./utils.mjs";

const ALMA_PROJECT_COLUMNS = ["project_path", "project", "workspace_path", "workspace", "working_directory", "cwd"];
const ANTIGRAVITY_PROJECT_KEYS = ["project_path", "project", "cwd", "workspace_root", "workspace_path", "workspace", "working_directory"];
const MAX_ERROR_SAMPLES = 10;

export const TOOL_RESULT_MAX_BYTES = 1800;
const TOOL_RESULT_COMPACT_MAX_CHARS = 600;
const TOOL_RESULT_NONZERO_EXIT_RE =
  /(?:exited with (?:status|code)\s*[:=]?\s*[1-9]\d*|exit(?:_code| status| code)\s*[:=]?\s*[1-9]\d*|returncode\s*[:=]\s*[1-9]\d*)/i;
const TOOL_RESULT_ERROR_SIGNAL_RE =
  /(?:\b(?:error|err!|exception|traceback|failed|failure|fatal|panic|segfault|enoent|eacces|econnrefused|etimedout|syntaxerror|typeerror|referenceerror|assertionerror|permission denied|command not found|segmentation fault|oom[- ]killed|out of memory|conflict|aborted)\b|报错|失败|异常|超时|权限不足|未找到)/i;
const TOOL_RESULT_KEY_OUTPUT_RE =
  /(?:\b(?:passed|pass|ok|succeeded|built|compiled|deployed|committed|pushed|merged|created|deleted|saved|wrote|installed|upgraded|reverted)\b|\b\d+\s+tests?\b|\bexit(?: code| status)?\s*[:=]?\s*0\b)/i;

function extractToolResultRawText(raw) {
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

function extractExplicitExitCode(obj) {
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

function pushErrorSample(samples, entry) {
  if (samples.length < MAX_ERROR_SAMPLES) {
    samples.push(entry);
  }
}

function formatErrorMessage(err, fallback = "Unknown error") {
  return err instanceof Error ? err.message : String(err || fallback);
}

function detectAlmaProjectColumn(roDb) {
  try {
    const cols = roDb.prepare("PRAGMA table_info(chat_threads)").all();
    const names = new Set(cols.map((c) => c.name));
    for (const candidate of ALMA_PROJECT_COLUMNS) {
      if (names.has(candidate)) return candidate;
    }
  } catch {
    // Ignore schema inspection errors and fall back to NULL project.
  }
  return null;
}

function extractAlmaMessage(rawJson, { stripPrivateTags: shouldStripPrivate = true } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return { status: "parse_error", error: formatErrorMessage(err, "Invalid JSON") };
  }
  if (!parsed || typeof parsed !== "object") return { status: "skipped" };
  const role = parsed.role;

  if (role === "tool") {
    const rawResult = parsed.content ?? parsed.result ?? parsed.output ?? parsed.error;
    const formatted = formatToolResultForL2(rawResult, {
      toolName: parsed.toolName || parsed.name || null,
      isError: Boolean(parsed.isError || parsed.is_error || parsed.error),
      exitCode: extractExplicitExitCode(parsed),
      source: "alma",
      stripPrivateTags: shouldStripPrivate,
    });
    if (!formatted) return { status: "skipped" };
    return { status: "ok", messages: [{ role: "tool", content: formatted, model: null }] };
  }

  if (role !== "user" && role !== "assistant") return { status: "skipped" };

  const parts = [];
  const toolMessages = [];
  if (Array.isArray(parsed.parts)) {
    for (const p of parsed.parts) {
      if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) {
        parts.push(p.text);
      } else if (p?.type === "tool-invocation" && p.toolInvocation?.toolName) {
        const ti = p.toolInvocation;
        const args = ti.args ? JSON.stringify(ti.args).slice(0, 300) : "";
        parts.push(`[tool:${ti.toolName}] ${args}`);
        const hasResult =
          ti.state === "result" ||
          ti.result !== undefined ||
          ti.output !== undefined ||
          ti.error !== undefined;
        if (hasResult) {
          const resultPayload = ti.result ?? ti.output ?? ti.error;
          const formatted = formatToolResultForL2(resultPayload, {
            toolName: ti.toolName,
            isError: Boolean(ti.isError || ti.is_error || ti.error || (ti.result && typeof ti.result === "object" && (ti.result.isError || ti.result.is_error))),
            exitCode: extractExplicitExitCode(ti) ?? extractExplicitExitCode(ti.result),
            source: "alma",
            stripPrivateTags: shouldStripPrivate,
          });
          if (formatted) {
            toolMessages.push({
              role: "tool",
              content: formatted,
              model: null,
              suffix: ti.toolCallId ? `:tool:${ti.toolCallId}` : `:tool:${toolMessages.length}`,
            });
          }
        }
      } else if (p?.type === "tool-result" || p?.type === "tool_result") {
        const formatted = formatToolResultForL2(p.result ?? p.output ?? p.content ?? p.error, {
          toolName: p.toolName || p.name || null,
          isError: Boolean(p.isError || p.is_error || p.error),
          exitCode: extractExplicitExitCode(p),
          source: "alma",
          stripPrivateTags: shouldStripPrivate,
        });
        if (formatted) {
          toolMessages.push({
            role: "tool",
            content: formatted,
            model: null,
            suffix: p.toolCallId || p.tool_use_id ? `:tool:${p.toolCallId || p.tool_use_id}` : `:tool:${toolMessages.length}`,
          });
        }
      }
    }
  } else if (typeof parsed.content === "string") {
    parts.push(parsed.content);
  } else if (Array.isArray(parsed.content)) {
    for (const item of parsed.content) {
      if (typeof item?.text === "string" && item.text.trim()) {
        parts.push(item.text);
      } else if (item?.type === "tool_result" || item?.type === "tool-result") {
        const formatted = formatToolResultForL2(item.content ?? item.result ?? item.output ?? item.error, {
          toolName: item.name || item.toolName || null,
          isError: Boolean(item.is_error || item.isError || item.error),
          exitCode: extractExplicitExitCode(item),
          source: "alma",
          stripPrivateTags: shouldStripPrivate,
        });
        if (formatted) {
          toolMessages.push({
            role: "tool",
            content: formatted,
            model: null,
            suffix: item.tool_use_id ? `:tool:${item.tool_use_id}` : `:tool:${toolMessages.length}`,
          });
        }
      }
    }
  }

  const out = [];
  const text = stripSystemWrappers(parts.join("\n"), {
    source: "alma",
    role,
    stripPrivateTags: shouldStripPrivate,
  });
  if (text) {
    out.push({ role, content: text, model: parsed.model || parsed.metadata?.model || null });
  }
  for (const tm of toolMessages) out.push(tm);
  if (out.length === 0) return { status: "skipped" };
  return { status: "ok", messages: out };
}

function statFingerprint(filePath, { optional = false } = {}) {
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

function readDbFingerprints(dbPath) {
  const resolved = fs.realpathSync(dbPath);
  const dbStat = statFingerprint(resolved);
  const walStat = statFingerprint(`${resolved}-wal`, { optional: true });
  return { resolved, dbStat, walStat };
}

function isValidStatFingerprint(fp) {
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

function sameStatFingerprint(a, b) {
  if (a === null && b === null) return true;
  if (!isValidStatFingerprint(a) || !isValidStatFingerprint(b)) return false;
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function collectAlma(cfg, { full = false, ingestBatchFn = ingestBatch } = {}) {
  const emptyTelemetry = {
    sessionsUpserted: 0,
    messagesInserted: 0,
    parseErrors: 0,
    skippedRows: 0,
    errorSamples: [],
  };
  if (!isEnabled(cfg.sources?.alma, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...emptyTelemetry };
  }
  const dbPath = cfg.sources.alma.dbPath;
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: true, skipped: true, reason: `not found: ${dbPath}`, error: null, ...emptyTelemetry };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  // Capture DB and -wal fingerprints before opening the database so concurrent
  // writes during a scan produce a mismatch on the next incremental run.
  const { dbStat, walStat } = readDbFingerprints(dbPath);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const cursor = full ? null : getMeta(archiveDb, "cursor:alma");
    const fingerprintsMatch =
      !full &&
      Boolean(cursor && typeof cursor === "object") &&
      sameStatFingerprint(cursor.dbStat, dbStat) &&
      sameStatFingerprint(cursor.walStat, walStat);

    if (fingerprintsMatch) {
      return { ok: true, skipped: false, error: null, ...emptyTelemetry };
    }

    const { sessions, messages, newRowCursor, parseErrors, skippedRows, errorSamples } = withReadonlyDb(dbPath, (roDb) => {
      const projectCol = detectAlmaProjectColumn(roDb);
      const projectSelect = projectCol ? `t.${projectCol} AS thread_project` : "NULL AS thread_project";
      const where = [];
      const params = [];
      if (cursor?.created_at && cursor?.id) {
        where.push("(m.created_at > ? OR (m.created_at = ? AND m.id > ?))");
        params.push(cursor.created_at, cursor.created_at, cursor.id);
      }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const rows = roDb
        .prepare(
          `SELECT m.id, m.thread_id, m.message, m.created_at,
                  t.title AS thread_title, t.created_at AS thread_created_at, t.updated_at AS thread_updated_at,
                  ${projectSelect}
           FROM chat_messages m
           LEFT JOIN chat_threads t ON t.id = m.thread_id
           ${clause}
           ORDER BY m.created_at ASC, m.id ASC`,
        )
        .all(...params);

      const sessionMap = new Map();
      const outMsgs = [];
      const samples = [];
      let parseErrCount = 0;
      let skippedRowCount = 0;
      let lastRowCursor =
        cursor?.created_at && cursor?.id
          ? { created_at: cursor.created_at, id: cursor.id }
          : null;

      for (const r of rows) {
        lastRowCursor = { created_at: r.created_at, id: r.id };
        const threadProject = normalizeProjectPath(r.thread_project) || null;
        if (threadProject && isExcluded(threadProject)) {
          skippedRowCount += 1;
          continue;
        }

        const extracted = extractAlmaMessage(r.message, { stripPrivateTags: shouldStripPrivate });
        if (extracted.status === "parse_error") {
          parseErrCount += 1;
          pushErrorSample(samples, {
            type: "parse_error",
            id: r.id,
            threadId: r.thread_id,
            error: extracted.error,
          });
          continue;
        }
        if (extracted.status !== "ok") {
          skippedRowCount += 1;
          continue;
        }
        const extractedMsgs = Array.isArray(extracted.messages) ? extracted.messages : [extracted.message];
        const ts = toIsoAndMs(r.created_at);

        if (!sessionMap.has(r.thread_id)) {
          const tc = toIsoAndMs(r.thread_created_at ?? r.created_at);
          const tu = toIsoAndMs(r.thread_updated_at ?? r.created_at);
          const cleanTitle = shouldStripPrivate ? stripPrivateTags(r.thread_title || "") : (r.thread_title || "");
          sessionMap.set(r.thread_id, {
            id: `alma:${r.thread_id}`,
            source: "alma",
            title: sanitizeSingleLine(cleanTitle),
            project: threadProject,
            created_at: tc.iso,
            created_at_ms: tc.ms,
            updated_at: tu.iso,
            updated_at_ms: tu.ms,
          });
        }

        for (const msg of extractedMsgs) {
          outMsgs.push({
            id: `alma:${r.id}${msg.suffix || ""}`,
            session_id: `alma:${r.thread_id}`,
            source: "alma",
            role: msg.role,
            content: msg.content,
            model: msg.model,
            created_at: ts.iso,
            created_at_ms: ts.ms,
          });
        }
      }

      return {
        sessions: [...sessionMap.values()],
        messages: outMsgs,
        newRowCursor: lastRowCursor,
        parseErrors: parseErrCount,
        skippedRows: skippedRowCount,
        errorSamples: samples,
      };
    });

    const stats = ingestBatchFn(
      archiveDb,
      { sessions, messages },
      { stripPrivateTags: shouldStripPrivate, alreadyCleaned: true },
    );
    const cursorAdvanced = Boolean(
      newRowCursor &&
        (newRowCursor.created_at !== cursor?.created_at || newRowCursor.id !== cursor?.id),
    );
    const fingerprintsChanged =
      !cursor ||
      typeof cursor !== "object" ||
      !sameStatFingerprint(cursor.dbStat, dbStat) ||
      !sameStatFingerprint(cursor.walStat, walStat);

    if (full || cursorAdvanced || fingerprintsChanged) {
      const nextCursor = {
        ...(newRowCursor ? { created_at: newRowCursor.created_at, id: newRowCursor.id } : {}),
        dbStat,
        walStat,
      };
      setMeta(archiveDb, "cursor:alma", nextCursor);
    }
    return {
      ok: true,
      skipped: false,
      error: null,
      ...stats,
      parseErrors,
      skippedRows,
      errorSamples,
    };
  });
}

function extractAntigravityProject(obj) {
  if (!obj || typeof obj !== "object") return null;
  for (const container of [obj, obj.metadata]) {
    if (!container || typeof container !== "object") continue;
    for (const key of ANTIGRAVITY_PROJECT_KEYS) {
      const normalized = normalizeProjectPath(container[key]);
      if (normalized) return normalized;
    }
  }
  return null;
}

function parseAntigravityEvent(obj, convId, { stripPrivateTags: shouldStripPrivate = true } = {}) {
  const step = obj.step_index;
  const ts = toIsoAndMs(obj.created_at);

  if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
    const text = stripSystemWrappers(obj.content, {
      source: "antigravity",
      role: "user",
      stripPrivateTags: shouldStripPrivate,
    });
    if (!text) return null;
    return {
      id: `agy:${convId}:${step}`,
      session_id: `agy:${convId}`,
      source: "antigravity",
      role: "user",
      content: text,
      model: null,
      created_at: ts.iso,
      created_at_ms: ts.ms,
    };
  }

  if (obj.type === "PLANNER_RESPONSE") {
    const parts = [];
    if (typeof obj.content === "string" && obj.content.trim()) {
      parts.push(obj.content.trim());
    }
    if (typeof obj.response === "string" && obj.response.trim()) {
      parts.push(obj.response.trim());
    }
    if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const name = tc?.name || tc?.tool_name;
        if (!name) continue;
        const args = tc.arguments || tc.args;
        const argStr = args ? (typeof args === "string" ? args : JSON.stringify(args)).slice(0, 260) : "";
        parts.push(`[tool:${name}] ${argStr}`);
      }
    }
    const text = stripSystemWrappers(parts.join("\n"), {
      source: "antigravity",
      role: "assistant",
      stripPrivateTags: shouldStripPrivate,
    });
    if (!text) return null;
    return {
      id: `agy:${convId}:${step}`,
      session_id: `agy:${convId}`,
      source: "antigravity",
      role: "assistant",
      content: text,
      model: obj.model || null,
      created_at: ts.iso,
      created_at_ms: ts.ms,
    };
  }

  if (
    obj.type === "TOOL_RESULT" ||
    obj.type === "TOOL_RESPONSE" ||
    obj.type === "COMMAND_OUTPUT" ||
    obj.type === "RUN_COMMAND_OUTPUT" ||
    obj.type === "tool_result"
  ) {
    const rawResult = obj.error ?? obj.output ?? obj.result ?? obj.content ?? obj.response;
    const formatted = formatToolResultForL2(rawResult, {
      toolName: obj.tool_name || obj.toolName || obj.name || null,
      isError: Boolean(obj.is_error || obj.isError || obj.status === "error" || obj.status === "failed" || obj.error),
      exitCode: extractExplicitExitCode(obj),
      source: "antigravity",
      stripPrivateTags: shouldStripPrivate,
    });
    if (!formatted) return null;
    return {
      id: `agy:${convId}:${step}`,
      session_id: `agy:${convId}`,
      source: "antigravity",
      role: "tool",
      content: formatted,
      model: null,
      created_at: ts.iso,
      created_at_ms: ts.ms,
    };
  }

  return null;
}

function readRangeSync(filePath, startOffset, length) {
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

export function collectAntigravity(cfg, { full = false, ingestBatchFn = ingestBatch } = {}) {
  const emptyTelemetry = {
    filesScanned: 0,
    sessionsUpserted: 0,
    messagesInserted: 0,
    ioErrors: 0,
    parseErrors: 0,
    errorSamples: [],
  };
  if (!isEnabled(cfg.sources?.antigravity, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...emptyTelemetry };
  }
  const brainDir = cfg.sources.antigravity.brainDir;
  if (!brainDir || !fs.existsSync(brainDir)) {
    return { ok: true, skipped: true, reason: `not found: ${brainDir}`, error: null, ...emptyTelemetry };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const fileStates = full ? {} : (getMeta(archiveDb, "cursor:antigravity") || {});
    const nextFileStates = { ...fileStates };
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    const pendingSessions = [];
    const pendingMessages = [];
    const errorSamples = [];
    let filesScanned = 0;
    let ioErrors = 0;
    let parseErrors = 0;

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const convId = ent.name;
      const transcriptPath = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");

      let stat;
      try {
        stat = fs.statSync(transcriptPath);
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
        ioErrors += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "stat",
          convId,
          path: transcriptPath,
          error: formatErrorMessage(err, "statSync failed"),
        });
        continue;
      }

      const prev = fileStates[convId];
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
        continue;
      }

      const canResume = hasValidPrevOffset && prev.ino === stat.ino && stat.size >= prev.offset;
      const startOffset = canResume ? prev.offset : 0;
      const bytesToRead = stat.size - startOffset;

      let chunk;
      try {
        chunk = readRangeSync(transcriptPath, startOffset, bytesToRead);
      } catch (err) {
        ioErrors += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "read",
          convId,
          path: transcriptPath,
          offset: startOffset,
          error: formatErrorMessage(err, "readRangeSync failed"),
        });
        continue;
      }

      filesScanned += 1;

      const messages = [];
      let firstTitle =
        canResume && startOffset > 0 && typeof prev.firstTitle === "string" ? prev.firstTitle : "";
      let firstTs =
        canResume &&
        startOffset > 0 &&
        prev.firstTs &&
        typeof prev.firstTs.iso === "string" &&
        typeof prev.firstTs.ms === "number"
          ? prev.firstTs
          : null;
      let project =
        canResume && startOffset > 0 ? (normalizeProjectPath(prev.project) || null) : null;
      let lastTs = null;
      let nextOffset = startOffset;

      const pushParsedObj = (obj) => {
        if (!obj || typeof obj !== "object") return;
        if (!project) {
          project = extractAntigravityProject(obj);
        }
        const msg = parseAntigravityEvent(obj, convId, { stripPrivateTags: shouldStripPrivate });
        if (!msg) return;
        if (!firstTs) firstTs = { iso: msg.created_at, ms: msg.created_at_ms };
        lastTs = { iso: msg.created_at, ms: msg.created_at_ms };
        if (!firstTitle && msg.role === "user") {
          firstTitle = sanitizeSingleLine(msg.content).slice(0, 90);
        }
        messages.push(msg);
      };

      const parseTrailingSlice = (slice) => {
        if (!slice || slice.length === 0) return;
        const trimmed = slice.toString("utf8").trim();
        if (!trimmed) return;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === "object") {
            pushParsedObj(obj);
            nextOffset = startOffset + chunk.length;
          }
        } catch {
          // Incomplete trailing JSON line; leave offset unadvanced until more bytes arrive.
        }
      };

      if (chunk.length > 0) {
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
              parseErrors += 1;
              pushErrorSample(errorSamples, {
                type: "parse_error",
                convId,
                path: transcriptPath,
                lineIndex: lineIdx,
                error: formatErrorMessage(err, "Invalid JSONL line"),
              });
              continue;
            }
            pushParsedObj(obj);
          }
          if (lastNewlineIdx + 1 < chunk.length) {
            parseTrailingSlice(chunk.subarray(lastNewlineIdx + 1));
          }
        } else {
          parseTrailingSlice(chunk);
        }
      }

      if (messages.length > 0 && !(project && isExcluded(project))) {
        pendingSessions.push({
          id: `agy:${convId}`,
          source: "antigravity",
          title: firstTitle || convId,
          project,
          created_at: firstTs.iso,
          created_at_ms: firstTs.ms,
          updated_at: lastTs.iso,
          updated_at_ms: lastTs.ms,
        });
        for (const msg of messages) {
          pendingMessages.push(msg);
        }
      }

      nextFileStates[convId] = {
        offset: nextOffset,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        firstTitle,
        firstTs,
        ...(project ? { project } : {}),
      };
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
      setMeta(archiveDb, "cursor:antigravity", nextFileStates);
    }

    return {
      ok: true,
      skipped: false,
      error: null,
      filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
      ioErrors,
      parseErrors,
      errorSamples,
    };
  });
}

function listJsonlFilesRecursive(rootDir, { errorSamples = [], ioErrorsRef = { count: 0 } } = {}) {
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

function scanIncrementalJsonlChunk(chunk, startOffset, onObject, onParseError) {
  if (!chunk || chunk.length === 0) return startOffset;
  const lastNewlineIdx = chunk.lastIndexOf(0x0a);
  if (lastNewlineIdx !== -1) {
    const completeText = chunk.subarray(0, lastNewlineIdx + 1).toString("utf8");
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
    return startOffset + lastNewlineIdx + 1;
  }

  const trimmed = chunk.toString("utf8").trim();
  if (trimmed) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") {
        onObject(obj);
        return startOffset + chunk.length;
      }
    } catch {
      // Incomplete trailing JSON line; leave offset unadvanced until more bytes arrive.
    }
  }
  return startOffset;
}

const GENERIC_PROJECT_KEYS = [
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

function extractProjectFromContainers(containers) {
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    for (const key of GENERIC_PROJECT_KEYS) {
      const raw = container[key];
      if (typeof raw !== "string" || !raw.trim()) continue;
      const normalized = normalizeProjectPath(raw);
      if (normalized) return normalized;
    }
  }
  return null;
}

function extractTextBlocks(content, { includeToolUse = true } = {}) {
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

function parseClaudeRecords(obj, { sessionId, lineSeq, stripPrivateTags: shouldStripPrivate = true } = {}) {
  if (!obj || typeof obj !== "object") return [];
  if (obj.isMeta === true) return [];

  let role = null;
  if (obj.type === "user" || obj.type === "assistant") {
    role = obj.message?.role === "user" || obj.message?.role === "assistant" ? obj.message.role : obj.type;
  } else if (obj.role === "user" || obj.role === "assistant") {
    role = obj.role;
  } else {
    return [];
  }

  const rawContent = obj.message?.content ?? obj.content;
  const parts = extractTextBlocks(rawContent, { includeToolUse: role === "assistant" });
  const text = stripSystemWrappers(parts.join("\n"), {
    source: "claude",
    role,
    stripPrivateTags: shouldStripPrivate,
  });

  const ts = toIsoAndMs(obj.timestamp ?? obj.created_at ?? obj.createdAt);
  const msgKey = typeof obj.uuid === "string" && obj.uuid.trim()
    ? obj.uuid.trim()
    : typeof obj.id === "string" && obj.id.trim()
      ? obj.id.trim()
      : `line:${lineSeq}`;

  const out = [];
  if (text) {
    out.push({
      id: `claude:${sessionId}:${msgKey}`,
      session_id: `claude:${sessionId}`,
      source: "claude",
      role,
      content: text,
      model: role === "assistant" ? (obj.message?.model || obj.model || null) : null,
      created_at: ts.iso,
      created_at_ms: ts.ms,
    });
  }

  if (Array.isArray(rawContent)) {
    const toolResultMeta = obj.toolUseResult && typeof obj.toolUseResult === "object" ? obj.toolUseResult : null;
    for (let i = 0; i < rawContent.length; i += 1) {
      const item = rawContent[i];
      if (!item || typeof item !== "object" || item.type !== "tool_result") continue;
      const formatted = formatToolResultForL2(item.content ?? item.output ?? item.result ?? toolResultMeta, {
        toolName: item.name || item.tool_name || toolResultMeta?.toolName || null,
        isError: Boolean(item.is_error || item.isError || toolResultMeta?.isError || toolResultMeta?.is_error),
        exitCode: extractExplicitExitCode(item) ?? extractExplicitExitCode(toolResultMeta),
        source: "claude",
        stripPrivateTags: shouldStripPrivate,
      });
      if (!formatted) continue;
      const trKey = typeof item.tool_use_id === "string" && item.tool_use_id.trim()
        ? item.tool_use_id.trim()
        : String(i);
      out.push({
        id: `claude:${sessionId}:${msgKey}:tool:${trKey}`,
        session_id: `claude:${sessionId}`,
        source: "claude",
        role: "tool",
        content: formatted,
        model: null,
        created_at: ts.iso,
        created_at_ms: ts.ms,
      });
    }
  }

  return out;
}

export function collectClaude(cfg, { full = false } = {}) {
  const emptyTelemetry = {
    filesScanned: 0,
    sessionsUpserted: 0,
    messagesInserted: 0,
    ioErrors: 0,
    parseErrors: 0,
    errorSamples: [],
  };
  if (!isEnabled(cfg.sources?.claude, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...emptyTelemetry };
  }
  const projectsDir = cfg.sources.claude.projectsDir;
  if (!projectsDir || !fs.existsSync(projectsDir)) {
    return { ok: true, skipped: true, reason: `not found: ${projectsDir}`, error: null, ...emptyTelemetry };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const fileStates = full ? {} : (getMeta(archiveDb, "cursor:claude") || {});
    const nextFileStates = { ...fileStates };
    const errorSamples = [];
    const ioErrorsRef = { count: 0 };
    const jsonlFiles = listJsonlFilesRecursive(projectsDir, { errorSamples, ioErrorsRef });
    const pendingSessions = [];
    const pendingMessages = [];
    let filesScanned = 0;
    let parseErrors = 0;

    for (const filePath of jsonlFiles) {
      const relKey = path.relative(projectsDir, filePath).replace(/\\/g, "/");
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
        ioErrorsRef.count += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "stat",
          path: filePath,
          error: formatErrorMessage(err, "statSync failed"),
        });
        continue;
      }

      const prev = fileStates[relKey];
      const hasValidPrevOffset =
        !full &&
        prev &&
        typeof prev.offset === "number" &&
        Number.isFinite(prev.offset) &&
        prev.offset >= 0;

      if (
        hasValidPrevOffset &&
        prev.ino === stat.ino &&
        prev.size === stat.size &&
        prev.mtimeMs === stat.mtimeMs
      ) {
        continue;
      }

      const canResume = hasValidPrevOffset && prev.ino === stat.ino && stat.size >= prev.offset;
      const startOffset = canResume ? prev.offset : 0;
      const bytesToRead = stat.size - startOffset;

      let chunk;
      try {
        chunk = readRangeSync(filePath, startOffset, bytesToRead);
      } catch (err) {
        ioErrorsRef.count += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "read",
          path: filePath,
          offset: startOffset,
          error: formatErrorMessage(err, "readRangeSync failed"),
        });
        continue;
      }

      filesScanned += 1;

      const messages = [];
      let lineSeq = canResume && startOffset > 0 && Number.isInteger(prev.lineSeq) ? prev.lineSeq : 0;
      let sessionId =
        canResume && startOffset > 0 && typeof prev.sessionId === "string" && prev.sessionId
          ? prev.sessionId
          : path.basename(filePath, ".jsonl");
      let firstTitle =
        canResume && startOffset > 0 && typeof prev.firstTitle === "string" ? prev.firstTitle : "";
      let firstTs =
        canResume &&
        startOffset > 0 &&
        prev.firstTs &&
        typeof prev.firstTs.iso === "string" &&
        typeof prev.firstTs.ms === "number"
          ? prev.firstTs
          : null;
      let project =
        canResume && startOffset > 0 ? (normalizeProjectPath(prev.project) || null) : null;
      let lastTs = null;

      const nextOffset = scanIncrementalJsonlChunk(
        chunk,
        startOffset,
        (obj) => {
          lineSeq += 1;
          if (!obj || typeof obj !== "object") return;
          const explicitSid =
            typeof obj.sessionId === "string" && obj.sessionId.trim()
              ? obj.sessionId.trim()
              : typeof obj.session_id === "string" && obj.session_id.trim()
                ? obj.session_id.trim()
                : null;
          if (explicitSid && messages.length === 0) {
            sessionId = explicitSid;
          }
          if (!project) {
            project = extractProjectFromContainers([obj, obj.metadata]);
          }
          const parsedMsgs = parseClaudeRecords(obj, {
            sessionId,
            lineSeq,
            stripPrivateTags: shouldStripPrivate,
          });
          if (parsedMsgs.length === 0) return;
          for (const msg of parsedMsgs) {
            if (!firstTs) firstTs = { iso: msg.created_at, ms: msg.created_at_ms };
            lastTs = { iso: msg.created_at, ms: msg.created_at_ms };
            if (!firstTitle && msg.role === "user") {
              const cleanTitle = shouldStripPrivate ? stripPrivateTags(msg.content) : msg.content;
              firstTitle = sanitizeSingleLine(cleanTitle).slice(0, 90);
            }
            messages.push(msg);
          }
        },
        (err, lineIdx) => {
          lineSeq += 1;
          parseErrors += 1;
          pushErrorSample(errorSamples, {
            type: "parse_error",
            path: filePath,
            lineIndex: lineIdx,
            error: formatErrorMessage(err, "Invalid JSONL line"),
          });
        },
      );

      if (messages.length > 0 && !(project && isExcluded(project))) {
        pendingSessions.push({
          id: `claude:${sessionId}`,
          source: "claude",
          title: firstTitle || sessionId,
          project,
          created_at: firstTs.iso,
          created_at_ms: firstTs.ms,
          updated_at: lastTs.iso,
          updated_at_ms: lastTs.ms,
        });
        for (const msg of messages) {
          pendingMessages.push(msg);
        }
      }

      nextFileStates[relKey] = {
        offset: nextOffset,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        lineSeq,
        sessionId,
        firstTitle,
        firstTs,
        ...(project ? { project } : {}),
      };
    }

    const stats =
      pendingSessions.length > 0 || pendingMessages.length > 0
        ? ingestBatch(
            archiveDb,
            { sessions: pendingSessions, messages: pendingMessages },
            { stripPrivateTags: shouldStripPrivate },
          )
        : { sessionsUpserted: 0, messagesInserted: 0 };

    if (full || filesScanned > 0) {
      setMeta(archiveDb, "cursor:claude", nextFileStates);
    }

    return {
      ok: true,
      skipped: false,
      error: null,
      filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
      ioErrors: ioErrorsRef.count,
      parseErrors,
      errorSamples,
    };
  });
}

function parseCodexRecord(
  obj,
  { sessionId, lineSeq, fallbackModel = null, stripPrivateTags: shouldStripPrivate = true } = {},
) {
  if (!obj || typeof obj !== "object") return null;

  let role = null;
  let parts = [];
  let isEventMsg = false;
  let model = null;

  if (obj.type === "response_item" && obj.payload && typeof obj.payload === "object") {
    const p = obj.payload;
    if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
      role = p.role;
      parts = extractTextBlocks(p.content, { includeToolUse: role === "assistant" });
      model = p.model || null;
    } else if (p.type === "function_call" && p.name) {
      role = "assistant";
      const args = p.arguments
        ? (typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments)).slice(0, 300)
        : "";
      parts = [`[tool:${p.name}] ${args}`.trim()];
      model = p.model || null;
    } else if (p.type === "function_call_output") {
      const formatted = formatToolResultForL2(p.output ?? p.result ?? p.content, {
        toolName: p.name || p.call_id || null,
        isError: Boolean(p.is_error || p.isError),
        exitCode: extractExplicitExitCode(p),
        source: "codex",
        stripPrivateTags: shouldStripPrivate,
      });
      if (!formatted) return null;
      const ts = toIsoAndMs(obj.timestamp ?? p.timestamp ?? obj.created_at ?? obj.createdAt);
      const rawId = p.call_id ?? p.id ?? obj.id;
      const msgKey = typeof rawId === "string" && rawId.trim() ? `tool:${rawId.trim()}` : `line:${lineSeq}`;
      return {
        id: `codex:${sessionId}:${msgKey}`,
        session_id: `codex:${sessionId}`,
        source: "codex",
        role: "tool",
        content: formatted,
        model: null,
        created_at: ts.iso,
        created_at_ms: ts.ms,
        _isEventMsg: false,
      };
    } else {
      return null;
    }
  } else if (obj.type === "event_msg" && obj.payload && typeof obj.payload === "object") {
    const p = obj.payload;
    if (p.type === "user_message" || p.type === "agent_message") {
      role = p.type === "user_message" ? "user" : "assistant";
      const raw = p.message ?? p.text ?? p.content;
      parts = extractTextBlocks(raw, { includeToolUse: false });
      isEventMsg = true;
    } else {
      return null;
    }
  } else if (
    (obj.type === "message" || !obj.type) &&
    (obj.role === "user" || obj.role === "assistant")
  ) {
    role = obj.role;
    parts = extractTextBlocks(obj.content, { includeToolUse: role === "assistant" });
    model = obj.model || null;
  } else {
    return null;
  }

  const text = stripSystemWrappers(parts.join("\n"), {
    source: "codex",
    role,
    stripPrivateTags: shouldStripPrivate,
  });
  if (!text) return null;

  const ts = toIsoAndMs(obj.timestamp ?? obj.payload?.timestamp ?? obj.created_at ?? obj.createdAt);
  const rawId = obj.payload?.id ?? obj.id;
  const msgKey = typeof rawId === "string" && rawId.trim() ? rawId.trim() : `line:${lineSeq}`;

  return {
    id: `codex:${sessionId}:${msgKey}`,
    session_id: `codex:${sessionId}`,
    source: "codex",
    role,
    content: text,
    model: role === "assistant" ? (model || obj.model || fallbackModel || null) : null,
    created_at: ts.iso,
    created_at_ms: ts.ms,
    _isEventMsg: isEventMsg,
  };
}

export function collectCodex(cfg, { full = false } = {}) {
  const emptyTelemetry = {
    filesScanned: 0,
    sessionsUpserted: 0,
    messagesInserted: 0,
    ioErrors: 0,
    parseErrors: 0,
    errorSamples: [],
  };
  if (!isEnabled(cfg.sources?.codex, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...emptyTelemetry };
  }
  const sessionsDir = cfg.sources.codex.sessionsDir;
  if (!sessionsDir || !fs.existsSync(sessionsDir)) {
    return { ok: true, skipped: true, reason: `not found: ${sessionsDir}`, error: null, ...emptyTelemetry };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const fileStates = full ? {} : (getMeta(archiveDb, "cursor:codex") || {});
    const nextFileStates = { ...fileStates };
    const errorSamples = [];
    const ioErrorsRef = { count: 0 };
    const jsonlFiles = listJsonlFilesRecursive(sessionsDir, { errorSamples, ioErrorsRef });
    const pendingSessions = [];
    const pendingMessages = [];
    let filesScanned = 0;
    let parseErrors = 0;

    for (const filePath of jsonlFiles) {
      const relKey = path.relative(sessionsDir, filePath).replace(/\\/g, "/");
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
        ioErrorsRef.count += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "stat",
          path: filePath,
          error: formatErrorMessage(err, "statSync failed"),
        });
        continue;
      }

      const prev = fileStates[relKey];
      const hasValidPrevOffset =
        !full &&
        prev &&
        typeof prev.offset === "number" &&
        Number.isFinite(prev.offset) &&
        prev.offset >= 0;

      if (
        hasValidPrevOffset &&
        prev.ino === stat.ino &&
        prev.size === stat.size &&
        prev.mtimeMs === stat.mtimeMs
      ) {
        continue;
      }

      const canResume = hasValidPrevOffset && prev.ino === stat.ino && stat.size >= prev.offset;
      const startOffset = canResume ? prev.offset : 0;
      const bytesToRead = stat.size - startOffset;

      let chunk;
      try {
        chunk = readRangeSync(filePath, startOffset, bytesToRead);
      } catch (err) {
        ioErrorsRef.count += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "read",
          path: filePath,
          offset: startOffset,
          error: formatErrorMessage(err, "readRangeSync failed"),
        });
        continue;
      }

      filesScanned += 1;

      const messages = [];
      let lineSeq = canResume && startOffset > 0 && Number.isInteger(prev.lineSeq) ? prev.lineSeq : 0;
      let sessionId =
        canResume && startOffset > 0 && typeof prev.sessionId === "string" && prev.sessionId
          ? prev.sessionId
          : path.basename(filePath, ".jsonl");
      let firstTitle =
        canResume && startOffset > 0 && typeof prev.firstTitle === "string" ? prev.firstTitle : "";
      let firstTs =
        canResume &&
        startOffset > 0 &&
        prev.firstTs &&
        typeof prev.firstTs.iso === "string" &&
        typeof prev.firstTs.ms === "number"
          ? prev.firstTs
          : null;
      let project =
        canResume && startOffset > 0 ? (normalizeProjectPath(prev.project) || null) : null;
      let model =
        canResume && startOffset > 0 && typeof prev.model === "string" ? prev.model : null;
      let lastTs = null;

      const nextOffset = scanIncrementalJsonlChunk(
        chunk,
        startOffset,
        (obj) => {
          lineSeq += 1;
          if (!obj || typeof obj !== "object") return;
          if (obj.type === "session_meta") {
            const metaId = obj.payload?.id || obj.id;
            if (typeof metaId === "string" && metaId.trim() && messages.length === 0) {
              sessionId = metaId.trim();
            }
          } else if (messages.length === 0) {
            const explicitSid =
              (typeof obj.session_id === "string" && obj.session_id.trim()) ||
              (typeof obj.sessionId === "string" && obj.sessionId.trim()) ||
              (typeof obj.payload?.session_id === "string" && obj.payload.session_id.trim()) ||
              null;
            if (explicitSid) sessionId = explicitSid;
          }

          if (!project) {
            project = extractProjectFromContainers([obj, obj.payload, obj.metadata]);
          }
          const foundModel = obj.payload?.model || obj.payload?.info?.model || (obj.type === "turn_context" ? obj.model : null);
          if (typeof foundModel === "string" && foundModel.trim()) {
            model = foundModel.trim();
          }

          const parsed = parseCodexRecord(obj, {
            sessionId,
            lineSeq,
            fallbackModel: model,
            stripPrivateTags: shouldStripPrivate,
          });
          if (!parsed) return;

          const { _isEventMsg, ...msg } = parsed;
          // Deduplicate adjacent identical turn when Codex writes both response_item and event_msg.
          const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
          if (lastMsg && lastMsg.role === msg.role && lastMsg.content === msg.content) {
            if (_isEventMsg || !lastMsg.model) {
              return;
            }
          }

          if (!firstTs) firstTs = { iso: msg.created_at, ms: msg.created_at_ms };
          lastTs = { iso: msg.created_at, ms: msg.created_at_ms };
          if (!firstTitle && msg.role === "user") {
            const cleanTitle = shouldStripPrivate ? stripPrivateTags(msg.content) : msg.content;
            firstTitle = sanitizeSingleLine(cleanTitle).slice(0, 90);
          }
          messages.push(msg);
        },
        (err, lineIdx) => {
          lineSeq += 1;
          parseErrors += 1;
          pushErrorSample(errorSamples, {
            type: "parse_error",
            path: filePath,
            lineIndex: lineIdx,
            error: formatErrorMessage(err, "Invalid JSONL line"),
          });
        },
      );

      if (messages.length > 0 && !(project && isExcluded(project))) {
        pendingSessions.push({
          id: `codex:${sessionId}`,
          source: "codex",
          title: firstTitle || sessionId,
          project,
          created_at: firstTs.iso,
          created_at_ms: firstTs.ms,
          updated_at: lastTs.iso,
          updated_at_ms: lastTs.ms,
        });
        for (const msg of messages) {
          pendingMessages.push(msg);
        }
      }

      nextFileStates[relKey] = {
        offset: nextOffset,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        lineSeq,
        sessionId,
        firstTitle,
        firstTs,
        ...(project ? { project } : {}),
        ...(model ? { model } : {}),
      };
    }

    const stats =
      pendingSessions.length > 0 || pendingMessages.length > 0
        ? ingestBatch(
            archiveDb,
            { sessions: pendingSessions, messages: pendingMessages },
            { stripPrivateTags: shouldStripPrivate },
          )
        : { sessionsUpserted: 0, messagesInserted: 0 };

    if (full || filesScanned > 0) {
      setMeta(archiveDb, "cursor:codex", nextFileStates);
    }

    return {
      ok: true,
      skipped: false,
      error: null,
      filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
      ioErrors: ioErrorsRef.count,
      parseErrors,
      errorSamples,
    };
  });
}

function fileUriToProjectPath(rawUri) {
  if (typeof rawUri !== "string" || !rawUri.trim()) return null;
  const trimmed = rawUri.trim();
  if (trimmed.startsWith("file://")) {
    try {
      let pathname = decodeURIComponent(new URL(trimmed).pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) {
        pathname = pathname.slice(1);
      }
      return normalizeProjectPath(pathname) || null;
    } catch {
      return null;
    }
  }
  return normalizeProjectPath(trimmed) || null;
}

function readCursorWorkspaceProject(workspaceJsonPath) {
  if (!workspaceJsonPath || !fs.existsSync(workspaceJsonPath)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(workspaceJsonPath, "utf8"));
    if (!doc || typeof doc !== "object") return null;
    const raw = doc.folder || doc.workspace || doc.configuration || null;
    return fileUriToProjectPath(raw);
  } catch {
    return null;
  }
}

export function discoverCursorDbPaths(storageDir) {
  if (!storageDir || !fs.existsSync(storageDir)) return [];
  let st;
  try {
    st = fs.statSync(storageDir);
  } catch {
    return [];
  }

  const out = [];
  const seenReal = new Set();
  const addCandidate = (dbPath, workspaceJsonPath = null) => {
    if (!dbPath || !fs.existsSync(dbPath)) return;
    try {
      const dbStat = fs.statSync(dbPath);
      if (!dbStat.isFile()) return;
      const real = fs.realpathSync(dbPath);
      if (seenReal.has(real)) return;
      seenReal.add(real);
      out.push({ dbPath, realPath: real, workspaceJsonPath });
    } catch {
      // Ignore unreadable candidate during discovery; collector/doctor handle errors.
    }
  };

  if (st.isFile()) {
    addCandidate(storageDir, path.join(path.dirname(storageDir), "workspace.json"));
    return out;
  }

  if (!st.isDirectory()) return out;

  // Direct state.vscdb inside storageDir (e.g. if user configured globalStorage or a workspace dir)
  addCandidate(path.join(storageDir, "state.vscdb"), path.join(storageDir, "workspace.json"));

  // Standard Cursor User directory layout
  addCandidate(path.join(storageDir, "globalStorage", "state.vscdb"), null);

  const wsRoot = path.join(storageDir, "workspaceStorage");
  if (fs.existsSync(wsRoot)) {
    try {
      const entries = fs.readdirSync(wsRoot, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const wsDir = path.join(wsRoot, ent.name);
        addCandidate(path.join(wsDir, "state.vscdb"), path.join(wsDir, "workspace.json"));
      }
    } catch {
      // Ignore unreadable workspaceStorage dir here.
    }
  }

  return out;
}

function normalizeCursorRole(bubble) {
  if (!bubble || typeof bubble !== "object") return null;
  if (bubble.type === 1 || bubble.type === "user" || bubble.role === "user") return "user";
  if (
    bubble.type === 2 ||
    bubble.type === "ai" ||
    bubble.type === "assistant" ||
    bubble.role === "assistant" ||
    bubble.role === "ai"
  ) {
    return "assistant";
  }
  return null;
}

function extractCursorBubbleText(bubble) {
  if (!bubble || typeof bubble !== "object") return "";
  for (const field of ["text", "rawText", "content", "message"]) {
    const val = bubble[field];
    if (typeof val === "string" && val.trim()) return val;
    if (Array.isArray(val)) {
      const joined = extractTextBlocks(val, { includeToolUse: true }).join("\n");
      if (joined.trim()) return joined;
    }
  }
  return "";
}

function extractCursorProjectFromObj(obj, fallbackProject = null) {
  if (obj && typeof obj === "object") {
    for (const key of ["workspaceUri", "folderUri", "workspace", "folder"]) {
      const parsed = fileUriToProjectPath(obj[key]);
      if (parsed) return parsed;
    }
    const direct = extractProjectFromContainers([obj, obj.metadata, obj.context]);
    if (direct) return direct;
  }
  return fallbackProject;
}

const CURSOR_BUBBLE_QUERY_BATCH_SIZE = 500;

function hashCursorRawValue(value) {
  const hash = crypto.createHash("sha256");
  if (typeof value === "string") {
    hash.update(value, "utf8");
  } else if (value instanceof Uint8Array) {
    hash.update(value);
  } else if (value != null) {
    hash.update(String(value), "utf8");
  }
  return hash.digest("hex").slice(0, 32);
}

function decodeCursorRowText(value) {
  return typeof value === "string" ? value : Buffer.from(value).toString("utf8");
}

function getCursorBubbleKey(bubble, index) {
  if (bubble && typeof bubble === "object") {
    if (typeof bubble.bubbleId === "string" && bubble.bubbleId.trim()) return bubble.bubbleId.trim();
    if (typeof bubble.id === "string" && bubble.id.trim()) return bubble.id.trim();
  }
  return `b:${index}`;
}

function hashCursorKeyList(keys, limit = keys.length) {
  const hash = crypto.createHash("sha256");
  for (let i = 0; i < limit; i += 1) {
    hash.update(keys[i], "utf8");
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

function extractCursorSessionsFromDb(
  roDb,
  { workspaceProject, shouldStripPrivate, isExcluded, prevCheckpoint = null, getExistingMessageIds = null },
) {
  const tables = new Set(
    roDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name),
  );

  const prevComposers =
    prevCheckpoint && typeof prevCheckpoint.composers === "object" && prevCheckpoint.composers
      ? prevCheckpoint.composers
      : null;
  const prevItems =
    prevCheckpoint && typeof prevCheckpoint.items === "object" && prevCheckpoint.items
      ? prevCheckpoint.items
      : null;
  const nextComposers = {};
  const nextItems = {};

  const sessionMap = new Map();
  const messageMap = new Map();
  const errorSamples = [];
  let parseErrors = 0;
  let skippedRows = 0;

  const recordConversation = (
    rawSessionId,
    {
      title = "",
      project = null,
      createdAt = null,
      updatedAt = null,
      bubbles = [],
      incremental = false,
      allowMetadataOnly = false,
    },
  ) => {
    const sid = String(rawSessionId ?? "").trim();
    if (!sid || (!allowMetadataOnly && (!Array.isArray(bubbles) || bubbles.length === 0))) {
      skippedRows += 1;
      return false;
    }
    const resolvedProject = project || workspaceProject || null;
    if (resolvedProject && isExcluded(resolvedProject)) {
      skippedRows += Array.isArray(bubbles) ? bubbles.length : 0;
      return false;
    }

    const normalizedMsgs = [];
    let firstTs = null;
    let lastTs = null;
    let firstUserTitle = "";

    if (Array.isArray(bubbles)) {
      for (let i = 0; i < bubbles.length; i += 1) {
        const b = bubbles[i];
        const role = normalizeCursorRole(b);
        if (!role) {
          skippedRows += 1;
          continue;
        }
        const rawText = extractCursorBubbleText(b);
        const text = stripSystemWrappers(rawText, {
          source: "cursor",
          role,
          stripPrivateTags: shouldStripPrivate,
        });
        if (!text) {
          skippedRows += 1;
          continue;
        }
        const ts = toIsoAndMs(b.createdAt ?? b.timestamp ?? b.timingInfo?.clientStartTime ?? updatedAt ?? createdAt);
        if (!firstTs) firstTs = ts;
        lastTs = ts;
        if (!firstUserTitle && role === "user") {
          const cleanFirst = shouldStripPrivate ? stripPrivateTags(text) : text;
          firstUserTitle = sanitizeSingleLine(cleanFirst).slice(0, 90);
        }
        const bubbleKey = getCursorBubbleKey(b, i);
        const msgId = `cursor:${sid}:${bubbleKey}`;
        normalizedMsgs.push({
          id: msgId,
          session_id: `cursor:${sid}`,
          source: "cursor",
          role,
          content: text,
          model: role === "assistant" ? (b.modelInfo?.modelName || b.modelType || b.model || null) : null,
          created_at: ts.iso,
          created_at_ms: ts.ms,
        });
      }
    }

    if (normalizedMsgs.length === 0 && !allowMetadataOnly) return false;

    const tc = createdAt ? toIsoAndMs(createdAt) : (firstTs ?? toIsoAndMs(updatedAt));
    const tu = updatedAt ? toIsoAndMs(updatedAt) : (lastTs ?? tc);
    const hasExplicitTitle = typeof title === "string" && title.trim().length > 0;
    const rawTitle = hasExplicitTitle ? title : (incremental ? "" : (firstUserTitle || sid));
    const cleanTitle = rawTitle ? (shouldStripPrivate ? stripPrivateTags(rawTitle) : rawTitle) : "";
    const finalTitle = incremental
      ? (cleanTitle ? sanitizeSingleLine(cleanTitle) : "")
      : (sanitizeSingleLine(cleanTitle) || sid);

    const fullSessionId = `cursor:${sid}`;
    if (!sessionMap.has(fullSessionId)) {
      sessionMap.set(fullSessionId, {
        id: fullSessionId,
        source: "cursor",
        title: finalTitle,
        project: resolvedProject,
        created_at: tc.iso,
        created_at_ms: tc.ms,
        updated_at: tu.iso,
        updated_at_ms: tu.ms,
      });
    }
    for (const m of normalizedMsgs) {
      if (!messageMap.has(m.id)) {
        messageMap.set(m.id, m);
      }
    }
    return true;
  };

  if (tables.has("cursorDiskKV")) {
    const composerRows = roDb
      .prepare("SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'")
      .all();

    const bubbleRangeStmt = roDb.prepare("SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?");

    const parseBubbleRows = (bRows, sid) => {
      const prefix = `bubbleId:${sid}:`;
      const byBubbleId = new Map();
      for (const bRow of bRows) {
        const keyStr = String(bRow.key || "");
        let bId;
        if (keyStr.startsWith(prefix)) {
          bId = keyStr.slice(prefix.length);
        } else {
          const parts = keyStr.split(":");
          if (parts.length < 3) continue;
          bId = parts.slice(2).join(":");
        }
        if (!bId) continue;
        let parsed;
        try {
          parsed = JSON.parse(decodeCursorRowText(bRow.value));
        } catch (err) {
          parseErrors += 1;
          pushErrorSample(errorSamples, {
            type: "parse_error",
            table: "cursorDiskKV",
            key: bRow.key,
            error: formatErrorMessage(err, "Invalid JSON"),
          });
          continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        byBubbleId.set(bId, { bubbleId: bId, ...parsed });
      }
      return byBubbleId;
    };

    const fetchComposerBubblesByRange = (sid) => {
      const bRows = bubbleRangeStmt.all(`bubbleId:${sid}:`, `bubbleId:${sid};`);
      return parseBubbleRows(bRows, sid);
    };

    const fetchComposerBubblesByIds = (sid, bubbleIds) => {
      const byBubbleId = new Map();
      for (let i = 0; i < bubbleIds.length; i += CURSOR_BUBBLE_QUERY_BATCH_SIZE) {
        const chunk = bubbleIds.slice(i, i + CURSOR_BUBBLE_QUERY_BATCH_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const keys = chunk.map((bId) => `bubbleId:${sid}:${bId}`);
        const bRows = roDb
          .prepare(`SELECT key, value FROM cursorDiskKV WHERE key IN (${placeholders})`)
          .all(...keys);
        for (const [bId, bubble] of parseBubbleRows(bRows, sid)) {
          byBubbleId.set(bId, bubble);
        }
      }
      return byBubbleId;
    };

    const resolveKnownBubbleSet = (sid, keys, prevComp) => {
      const prevCount = Number.isInteger(prevComp?.n) && prevComp.n >= 0 ? prevComp.n : null;
      const prevPrefixHash = typeof prevComp?.p === "string" ? prevComp.p : null;
      if (
        prevCount !== null &&
        prevPrefixHash !== null &&
        keys.length >= prevCount &&
        hashCursorKeyList(keys, prevCount) === prevPrefixHash
      ) {
        return { prefixMatchedCount: prevCount, knownSet: null };
      }
      if (typeof getExistingMessageIds === "function") {
        const msgPrefix = `cursor:${sid}:`;
        const knownSet = new Set();
        for (const msgId of getExistingMessageIds(`cursor:${sid}`)) {
          if (msgId.startsWith(msgPrefix)) knownSet.add(msgId.slice(msgPrefix.length));
        }
        return { prefixMatchedCount: 0, knownSet };
      }
      return { prefixMatchedCount: 0, knownSet: null };
    };

    for (const row of composerRows) {
      const rowKey = String(row.key || "");
      const rawHash = hashCursorRawValue(row.value);
      const prevComp = prevComposers ? prevComposers[rowKey] : null;
      if (prevComp && typeof prevComp === "object" && prevComp.h === rawHash) {
        nextComposers[rowKey] = prevComp;
        continue;
      }

      const keySid = rowKey.slice("composerData:".length);
      let doc;
      try {
        doc = JSON.parse(decodeCursorRowText(row.value));
      } catch (err) {
        parseErrors += 1;
        pushErrorSample(errorSamples, {
          type: "parse_error",
          table: "cursorDiskKV",
          key: row.key,
          error: formatErrorMessage(err, "Invalid JSON"),
        });
        nextComposers[rowKey] = { h: rawHash };
        continue;
      }
      if (!doc || typeof doc !== "object") {
        skippedRows += 1;
        nextComposers[rowKey] = { h: rawHash };
        continue;
      }

      const sid = doc.composerId || keySid;
      const project = extractCursorProjectFromObj(doc, workspaceProject);
      const hasPrevCheckpoint = Boolean(prevComp && typeof prevComp === "object");
      const hadPrevSession = Boolean(hasPrevCheckpoint && prevComp.s === 1);

      let bubbles = [];
      let nextCount = 0;
      let nextPrefixHash = null;

      if (Array.isArray(doc.conversation) && doc.conversation.length > 0) {
        const allKeys = doc.conversation.map((b, i) => getCursorBubbleKey(b, i));
        const { prefixMatchedCount, knownSet } = hasPrevCheckpoint
          ? resolveKnownBubbleSet(sid, allKeys, prevComp)
          : { prefixMatchedCount: 0, knownSet: null };

        for (let i = prefixMatchedCount; i < doc.conversation.length; i += 1) {
          const b = doc.conversation[i];
          const bKey = allKeys[i];
          if (knownSet && knownSet.has(bKey)) continue;
          if (
            b &&
            typeof b === "object" &&
            !(typeof b.bubbleId === "string" && b.bubbleId.trim()) &&
            !(typeof b.id === "string" && b.id.trim())
          ) {
            bubbles.push({ ...b, id: bKey });
          } else {
            bubbles.push(b);
          }
        }
        nextCount = allKeys.length;
        nextPrefixHash = hashCursorKeyList(allKeys, nextCount);
      } else if (Array.isArray(doc.fullConversationHeadersOnly) && doc.fullConversationHeadersOnly.length > 0) {
        const headerIds = [];
        for (const hdr of doc.fullConversationHeadersOnly) {
          const bId = typeof hdr?.bubbleId === "string" ? hdr.bubbleId.trim() : "";
          if (bId) headerIds.push(bId);
        }

        const { prefixMatchedCount, knownSet } = hasPrevCheckpoint
          ? resolveKnownBubbleSet(sid, headerIds, prevComp)
          : { prefixMatchedCount: 0, knownSet: null };

        const missingIds = [];
        const missingSet = new Set();
        for (let i = prefixMatchedCount; i < headerIds.length; i += 1) {
          const bId = headerIds[i];
          if (knownSet && knownSet.has(bId)) continue;
          if (!missingSet.has(bId)) {
            missingSet.add(bId);
            missingIds.push(bId);
          }
        }

        let fetched = null;
        if (!hasPrevCheckpoint) {
          fetched = fetchComposerBubblesByRange(sid);
        } else if (missingIds.length > 0) {
          fetched = fetchComposerBubblesByIds(sid, missingIds);
        }

        const emittedSet = new Set();
        let contiguousKnown = prefixMatchedCount;
        let brokenContiguous = false;
        for (let i = prefixMatchedCount; i < headerIds.length; i += 1) {
          const bId = headerIds[i];
          if (knownSet && knownSet.has(bId)) {
            if (!brokenContiguous) contiguousKnown += 1;
            continue;
          }
          const b = fetched?.get(bId);
          if (b) {
            if (!brokenContiguous) contiguousKnown += 1;
            if (!emittedSet.has(bId)) {
              emittedSet.add(bId);
              bubbles.push(b);
            }
          } else {
            brokenContiguous = true;
          }
        }
        nextCount = contiguousKnown;
        nextPrefixHash = hashCursorKeyList(headerIds, nextCount);
      }

      const emitted = recordConversation(sid, {
        title: doc.name || doc.title || "",
        project,
        createdAt: doc.createdAt ?? null,
        updatedAt: doc.lastUpdatedAt ?? doc.updatedAt ?? null,
        bubbles,
        incremental: hadPrevSession,
        allowMetadataOnly: hadPrevSession && bubbles.length === 0,
      });

      const nextEntry = { h: rawHash };
      if (nextCount > 0 && nextPrefixHash) {
        nextEntry.n = nextCount;
        nextEntry.p = nextPrefixHash;
      }
      if (emitted || hadPrevSession) nextEntry.s = 1;
      nextComposers[rowKey] = nextEntry;
    }
  }

  if (tables.has("ItemTable")) {
    const itemRows = roDb
      .prepare(
        "SELECT key, value FROM ItemTable WHERE key IN ('workbench.panel.aichat.view.aichat.chatdata', 'composer.composerData')",
      )
      .all();

    for (const row of itemRows) {
      const rowKey = String(row.key || "");
      const rawHash = hashCursorRawValue(row.value);
      nextItems[rowKey] = rawHash;
      if (prevItems && prevItems[rowKey] === rawHash) {
        continue;
      }

      let doc;
      try {
        doc = JSON.parse(decodeCursorRowText(row.value));
      } catch (err) {
        parseErrors += 1;
        pushErrorSample(errorSamples, {
          type: "parse_error",
          table: "ItemTable",
          key: row.key,
          error: formatErrorMessage(err, "Invalid JSON"),
        });
        continue;
      }
      if (!doc || typeof doc !== "object") {
        skippedRows += 1;
        continue;
      }

      if (row.key === "workbench.panel.aichat.view.aichat.chatdata" && Array.isArray(doc.tabs)) {
        for (const tab of doc.tabs) {
          if (!tab || typeof tab !== "object") continue;
          const sid = tab.tabId || tab.id;
          const project = extractCursorProjectFromObj(tab, workspaceProject);
          recordConversation(sid, {
            title: tab.chatTitle || tab.title || "",
            project,
            createdAt: tab.createdAt ?? tab.lastSendTime ?? null,
            updatedAt: tab.lastSendTime ?? tab.updatedAt ?? null,
            bubbles: Array.isArray(tab.bubbles) ? tab.bubbles : [],
          });
        }
      } else if (row.key === "composer.composerData" && Array.isArray(doc.allComposers)) {
        for (const comp of doc.allComposers) {
          if (!comp || typeof comp !== "object") continue;
          const sid = comp.composerId || comp.id;
          const project = extractCursorProjectFromObj(comp, workspaceProject);
          recordConversation(sid, {
            title: comp.name || comp.title || "",
            project,
            createdAt: comp.createdAt ?? null,
            updatedAt: comp.lastUpdatedAt ?? comp.updatedAt ?? null,
            bubbles: Array.isArray(comp.conversation) ? comp.conversation : [],
          });
        }
      } else {
        skippedRows += 1;
      }
    }
  }

  return {
    sessions: [...sessionMap.values()],
    messages: [...messageMap.values()],
    parseErrors,
    skippedRows,
    errorSamples,
    checkpoint: {
      composers: nextComposers,
      items: nextItems,
    },
  };
}

export function collectCursor(cfg, { full = false } = {}) {
  const emptyTelemetry = {
    filesScanned: 0,
    sessionsUpserted: 0,
    messagesInserted: 0,
    ioErrors: 0,
    parseErrors: 0,
    skippedRows: 0,
    errorSamples: [],
  };
  if (!isEnabled(cfg.sources?.cursor, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...emptyTelemetry };
  }
  const storageDir = cfg.sources.cursor.storageDir;
  if (!storageDir || !fs.existsSync(storageDir)) {
    return { ok: true, skipped: true, reason: `not found: ${storageDir}`, error: null, ...emptyTelemetry };
  }

  const candidates = discoverCursorDbPaths(storageDir);
  if (candidates.length === 0) {
    return { ok: true, skipped: true, reason: `no state.vscdb found in: ${storageDir}`, error: null, ...emptyTelemetry };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const dbStates = full ? {} : (getMeta(archiveDb, "cursor:cursor") || {});
    const nextDbStates = { ...dbStates };
    const pendingSessions = [];
    const pendingMessages = [];
    const errorSamples = [];
    let filesScanned = 0;
    let ioErrors = 0;
    let parseErrors = 0;
    let skippedRows = 0;

    let existingMsgIdsStmt = null;
    const getExistingMessageIds = (sessionId) => {
      if (!existingMsgIdsStmt) {
        existingMsgIdsStmt = archiveDb.prepare("SELECT id FROM messages WHERE session_id = ?");
      }
      return existingMsgIdsStmt.all(sessionId).map((r) => r.id);
    };

    for (const candidate of candidates) {
      let fp;
      try {
        fp = readDbFingerprints(candidate.dbPath);
      } catch (err) {
        ioErrors += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "stat",
          path: candidate.dbPath,
          error: formatErrorMessage(err, "statSync failed"),
        });
        continue;
      }

      const dbKey = fp.resolved;
      const prev = dbStates[dbKey];
      const fingerprintsMatch =
        !full &&
        Boolean(prev && typeof prev === "object") &&
        sameStatFingerprint(prev.dbStat, fp.dbStat) &&
        sameStatFingerprint(prev.walStat, fp.walStat);

      if (fingerprintsMatch) {
        continue;
      }

      const hasPrevCheckpoint =
        !full &&
        Boolean(prev && typeof prev === "object") &&
        ((prev.composers && typeof prev.composers === "object") || (prev.items && typeof prev.items === "object"));
      const prevCheckpoint = hasPrevCheckpoint
        ? {
            composers: prev.composers && typeof prev.composers === "object" ? prev.composers : null,
            items: prev.items && typeof prev.items === "object" ? prev.items : null,
          }
        : null;

      const workspaceProject = readCursorWorkspaceProject(candidate.workspaceJsonPath);
      let extracted;
      try {
        extracted = withReadonlyDb(candidate.dbPath, (roDb) =>
          extractCursorSessionsFromDb(roDb, {
            workspaceProject,
            shouldStripPrivate,
            isExcluded,
            prevCheckpoint,
            getExistingMessageIds,
          }),
        );
      } catch (err) {
        ioErrors += 1;
        pushErrorSample(errorSamples, {
          type: "io_error",
          op: "sqlite",
          path: candidate.dbPath,
          error: formatErrorMessage(err, "SQLite read failed"),
        });
        continue;
      }

      filesScanned += 1;
      parseErrors += extracted.parseErrors;
      skippedRows += extracted.skippedRows;
      for (const s of extracted.errorSamples) {
        pushErrorSample(errorSamples, { path: candidate.dbPath, ...s });
      }
      for (const s of extracted.sessions) pendingSessions.push(s);
      for (const m of extracted.messages) pendingMessages.push(m);

      nextDbStates[dbKey] = {
        dbStat: fp.dbStat,
        walStat: fp.walStat,
        composers: extracted.checkpoint.composers,
        items: extracted.checkpoint.items,
      };
    }

    const stats =
      pendingSessions.length > 0 || pendingMessages.length > 0
        ? ingestBatch(
            archiveDb,
            { sessions: pendingSessions, messages: pendingMessages },
            { stripPrivateTags: shouldStripPrivate, alreadyCleaned: true },
          )
        : { sessionsUpserted: 0, messagesInserted: 0 };

    if (full || filesScanned > 0) {
      setMeta(archiveDb, "cursor:cursor", nextDbStates);
    }

    return {
      ok: true,
      skipped: false,
      error: null,
      filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
      ioErrors,
      parseErrors,
      skippedRows,
      errorSamples,
    };
  });
}

function runCollectorSafely(fn, fallbackTelemetry) {
  try {
    const res = fn();
    return {
      ok: true,
      skipped: false,
      error: null,
      ...fallbackTelemetry,
      ...res,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      error: formatErrorMessage(err, "Unknown collector error"),
      ...fallbackTelemetry,
    };
  }
}

export function collectAll(cfg, { full = false } = {}) {
  return {
    alma: runCollectorSafely(
      () => collectAlma(cfg, { full }),
      { sessionsUpserted: 0, messagesInserted: 0, parseErrors: 0, skippedRows: 0, errorSamples: [] },
    ),
    antigravity: runCollectorSafely(
      () => collectAntigravity(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, errorSamples: [] },
    ),
    claude: runCollectorSafely(
      () => collectClaude(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, errorSamples: [] },
    ),
    codex: runCollectorSafely(
      () => collectCodex(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, errorSamples: [] },
    ),
    cursor: runCollectorSafely(
      () => collectCursor(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, skippedRows: 0, errorSamples: [] },
    ),
  };
}
