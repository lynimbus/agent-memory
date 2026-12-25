/**
 * Lossless L2 collectors for:
 *   1. Alma (~/.config/alma/chat_threads.db)
 *   2. Antigravity (~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl)
 * (Obelisk's SQLite DB for Pi/Claude/Codex is federated directly read-only in
 *  src/store/obelisk.mjs and src/store/index.mjs; src/store.mjs is a thin facade.)
 */

import fs from "node:fs";
import path from "node:path";

import { compileProjectMatcher, isEnabled, normalizeProjectPath } from "./config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb, withReadonlyDb } from "./store.mjs";
import { sanitizeSingleLine, stripPrivateTags, stripSystemWrappers, toIsoAndMs } from "./utils.mjs";

const ALMA_PROJECT_COLUMNS = ["project_path", "project", "workspace_path", "workspace", "working_directory", "cwd"];
const ANTIGRAVITY_PROJECT_KEYS = ["project_path", "project", "cwd", "workspace_root", "workspace_path", "workspace", "working_directory"];
const MAX_ERROR_SAMPLES = 10;

// Truncation limits preserved for backward-compatible archive snapshots.
const ALMA_TOOL_ARGS_MAX_LEN = 300;
const ANTIGRAVITY_TOOL_ARGS_MAX_LEN = 260;
const SESSION_TITLE_MAX_LEN = 90;

// ASCII LF byte scanned directly on raw UTF-8 buffers so nextOffset advances by
// exact byte offset without splitting multi-byte UTF-8 sequences across chunks.
const NEWLINE_BYTE = 0x0a;

function pushErrorSample(samples, entry) {
  if (samples.length < MAX_ERROR_SAMPLES) {
    samples.push(entry);
  }
}

function formatErrorMessage(err, fallback = "Unknown error") {
  return err instanceof Error ? err.message : String(err || fallback);
}

function appendItems(target, items) {
  for (const item of items) {
    target.push(item);
  }
}

function createAlmaTelemetry() {
  return {
    sessionsUpserted: 0,
    messagesInserted: 0,
    parseErrors: 0,
    skippedRows: 0,
    errorSamples: [],
  };
}

function createAntigravityTelemetry() {
  return {
    filesScanned: 0,
    sessionsUpserted: 0,
    messagesInserted: 0,
    ioErrors: 0,
    parseErrors: 0,
    errorSamples: [],
  };
}

function commitCollectedBatch(
  archiveDb,
  { sessions, messages },
  { stripPrivateTags: shouldStripPrivate = true, cursorKey = null, nextCursor = null, shouldSaveCursor = false } = {},
) {
  const stats =
    sessions.length > 0 || messages.length > 0
      ? ingestBatch(archiveDb, { sessions, messages }, { stripPrivateTags: shouldStripPrivate })
      : { sessionsUpserted: 0, messagesInserted: 0 };

  if (shouldSaveCursor && cursorKey) {
    setMeta(archiveDb, cursorKey, nextCursor);
  }
  return stats;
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
  if (role !== "user" && role !== "assistant") return { status: "skipped" };

  const parts = [];
  if (Array.isArray(parsed.parts)) {
    for (const p of parsed.parts) {
      if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) {
        parts.push(p.text);
      } else if (p?.type === "tool-invocation" && p.toolInvocation?.toolName) {
        const args = p.toolInvocation.args ? JSON.stringify(p.toolInvocation.args).slice(0, ALMA_TOOL_ARGS_MAX_LEN) : "";
        parts.push(`[tool:${p.toolInvocation.toolName}] ${args}`);
      }
    }
  } else if (typeof parsed.content === "string") {
    parts.push(parsed.content);
  } else if (Array.isArray(parsed.content)) {
    for (const item of parsed.content) {
      if (typeof item?.text === "string" && item.text.trim()) {
        parts.push(item.text);
      }
    }
  }
  const text = stripSystemWrappers(parts.join("\n"), {
    source: "alma",
    role,
    stripPrivateTags: shouldStripPrivate,
  });
  if (!text) return { status: "skipped" };
  return { status: "ok", message: { role, content: text, model: parsed.model || parsed.metadata?.model || null } };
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

function readAlmaFingerprints(dbPath) {
  const resolved = fs.realpathSync(dbPath);
  const dbStat = statFingerprint(resolved);
  const walStat = statFingerprint(`${resolved}-wal`, { optional: true });
  return { dbStat, walStat };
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

function hasMatchingAlmaFingerprints(cursor, { dbStat, walStat }) {
  return Boolean(
    cursor &&
      typeof cursor === "object" &&
      sameStatFingerprint(cursor.dbStat, dbStat) &&
      sameStatFingerprint(cursor.walStat, walStat),
  );
}

function queryAlmaMessageRows(roDb, cursor) {
  const projectCol = detectAlmaProjectColumn(roDb);
  const projectSelect = projectCol ? `t.${projectCol} AS thread_project` : "NULL AS thread_project";
  const where = [];
  const params = [];
  if (cursor?.created_at && cursor?.id) {
    where.push("(m.created_at > ? OR (m.created_at = ? AND m.id > ?))");
    params.push(cursor.created_at, cursor.created_at, cursor.id);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return roDb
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
}

function buildAlmaSessionRecord(row, threadProject, shouldStripPrivate) {
  const tc = toIsoAndMs(row.thread_created_at ?? row.created_at);
  const tu = toIsoAndMs(row.thread_updated_at ?? row.created_at);
  const cleanTitle = shouldStripPrivate ? stripPrivateTags(row.thread_title || "") : (row.thread_title || "");
  return {
    id: `alma:${row.thread_id}`,
    source: "alma",
    title: sanitizeSingleLine(cleanTitle),
    project: threadProject,
    created_at: tc.iso,
    created_at_ms: tc.ms,
    updated_at: tu.iso,
    updated_at_ms: tu.ms,
  };
}

function buildAlmaMessageRecord(row, msg) {
  const ts = toIsoAndMs(row.created_at);
  return {
    id: `alma:${row.id}`,
    session_id: `alma:${row.thread_id}`,
    source: "alma",
    role: msg.role,
    content: msg.content,
    model: msg.model,
    created_at: ts.iso,
    created_at_ms: ts.ms,
  };
}

function collectAlmaBatchFromRows(rows, cursor, { isExcluded, shouldStripPrivate }) {
  const sessionMap = new Map();
  const messages = [];
  const errorSamples = [];
  let parseErrors = 0;
  let skippedRows = 0;
  let newRowCursor =
    cursor?.created_at && cursor?.id ? { created_at: cursor.created_at, id: cursor.id } : null;

  for (const row of rows) {
    newRowCursor = { created_at: row.created_at, id: row.id };
    const threadProject = normalizeProjectPath(row.thread_project) || null;
    if (threadProject && isExcluded(threadProject)) {
      skippedRows += 1;
      continue;
    }

    const extracted = extractAlmaMessage(row.message, { stripPrivateTags: shouldStripPrivate });
    if (extracted.status === "parse_error") {
      parseErrors += 1;
      pushErrorSample(errorSamples, {
        type: "parse_error",
        id: row.id,
        threadId: row.thread_id,
        error: extracted.error,
      });
      continue;
    }
    if (extracted.status !== "ok") {
      skippedRows += 1;
      continue;
    }

    if (!sessionMap.has(row.thread_id)) {
      sessionMap.set(row.thread_id, buildAlmaSessionRecord(row, threadProject, shouldStripPrivate));
    }
    messages.push(buildAlmaMessageRecord(row, extracted.message));
  }

  return {
    sessions: [...sessionMap.values()],
    messages,
    newRowCursor,
    parseErrors,
    skippedRows,
    errorSamples,
  };
}

export function collectAlma(cfg, { full = false } = {}) {
  if (!isEnabled(cfg.sources?.alma, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...createAlmaTelemetry() };
  }
  const dbPath = cfg.sources.alma.dbPath;
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: true, skipped: true, reason: `not found: ${dbPath}`, error: null, ...createAlmaTelemetry() };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  // Capture DB and -wal fingerprints before opening the database so concurrent
  // writes during a scan produce a mismatch on the next incremental run.
  const fingerprints = readAlmaFingerprints(dbPath);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const cursor = full ? null : getMeta(archiveDb, "cursor:alma");
    const fingerprintsMatch = hasMatchingAlmaFingerprints(cursor, fingerprints);
    if (!full && fingerprintsMatch) {
      return { ok: true, skipped: false, error: null, ...createAlmaTelemetry() };
    }

    const batch = withReadonlyDb(dbPath, (roDb) => {
      const rows = queryAlmaMessageRows(roDb, cursor);
      return collectAlmaBatchFromRows(rows, cursor, { isExcluded, shouldStripPrivate });
    });

    const { sessions, messages, newRowCursor, parseErrors, skippedRows, errorSamples } = batch;
    const cursorAdvanced = Boolean(
      newRowCursor && (newRowCursor.created_at !== cursor?.created_at || newRowCursor.id !== cursor?.id),
    );
    const nextCursor = {
      ...(newRowCursor ? { created_at: newRowCursor.created_at, id: newRowCursor.id } : {}),
      ...fingerprints,
    };
    const stats = commitCollectedBatch(
      archiveDb,
      { sessions, messages },
      {
        stripPrivateTags: shouldStripPrivate,
        cursorKey: "cursor:alma",
        nextCursor,
        shouldSaveCursor: full || cursorAdvanced || !fingerprintsMatch,
      },
    );

    return { ok: true, skipped: false, error: null, ...stats, parseErrors, skippedRows, errorSamples };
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

function formatAntigravityToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const parts = [];
  for (const tc of toolCalls) {
    const name = tc?.name || tc?.tool_name;
    if (!name) continue;
    const args = tc.arguments || tc.args;
    const argStr = args
      ? (typeof args === "string" ? args : JSON.stringify(args)).slice(0, ANTIGRAVITY_TOOL_ARGS_MAX_LEN)
      : "";
    parts.push(`[tool:${name}] ${argStr}`);
  }
  return parts;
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
    appendItems(parts, formatAntigravityToolCalls(obj.tool_calls));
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

function statAntigravityTranscript(transcriptPath, convId, errorSamples) {
  try {
    return { status: "ok", stat: fs.statSync(transcriptPath) };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "missing" };
    }
    pushErrorSample(errorSamples, {
      type: "io_error",
      op: "stat",
      convId,
      path: transcriptPath,
      error: formatErrorMessage(err, "statSync failed"),
    });
    return { status: "io_error" };
  }
}

function resolveAntigravityResumePlan(prev, stat, { full }) {
  const hasValidPrevOffset =
    !full &&
    Boolean(prev && typeof prev.offset === "number" && Number.isFinite(prev.offset) && prev.offset >= 0);

  if (hasValidPrevOffset && prev.ino === stat.ino && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
    return { unchanged: true };
  }

  const canResume = hasValidPrevOffset && prev.ino === stat.ino && stat.size >= prev.offset;
  const startOffset = canResume ? prev.offset : 0;
  const resumeFromSaved = canResume && startOffset > 0;
  const firstTitle = resumeFromSaved && typeof prev.firstTitle === "string" ? prev.firstTitle : "";
  const firstTs =
    resumeFromSaved &&
    prev.firstTs &&
    typeof prev.firstTs.iso === "string" &&
    typeof prev.firstTs.ms === "number"
      ? prev.firstTs
      : null;
  const project = resumeFromSaved ? normalizeProjectPath(prev.project) || null : null;

  return {
    unchanged: false,
    startOffset,
    bytesToRead: stat.size - startOffset,
    initialState: {
      messages: [],
      project,
      firstTitle,
      firstTs,
      lastTs: null,
      nextOffset: startOffset,
      parseErrors: 0,
    },
  };
}

function readAntigravityChunk(transcriptPath, convId, startOffset, bytesToRead, errorSamples) {
  try {
    return { status: "ok", chunk: readRangeSync(transcriptPath, startOffset, bytesToRead) };
  } catch (err) {
    pushErrorSample(errorSamples, {
      type: "io_error",
      op: "read",
      convId,
      path: transcriptPath,
      offset: startOffset,
      error: formatErrorMessage(err, "readRangeSync failed"),
    });
    return { status: "io_error" };
  }
}

function applyAntigravityObject(state, obj, convId, { shouldStripPrivate }) {
  if (!obj || typeof obj !== "object") return state;
  const project = state.project || extractAntigravityProject(obj);
  const msg = parseAntigravityEvent(obj, convId, { stripPrivateTags: shouldStripPrivate });
  if (!msg) return project === state.project ? state : { ...state, project };

  const msgTs = { iso: msg.created_at, ms: msg.created_at_ms };
  const firstTs = state.firstTs || msgTs;
  const firstTitle =
    !state.firstTitle && msg.role === "user"
      ? sanitizeSingleLine(msg.content).slice(0, SESSION_TITLE_MAX_LEN)
      : state.firstTitle;

  state.messages.push(msg);
  return {
    ...state,
    project,
    firstTitle,
    firstTs,
    lastTs: msgTs,
  };
}

function parseAntigravityCompleteLines(state, completeText, { convId, transcriptPath, shouldStripPrivate, errorSamples }) {
  const lines = completeText.split(/\r?\n/);
  let nextState = state;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      nextState = { ...nextState, parseErrors: nextState.parseErrors + 1 };
      pushErrorSample(errorSamples, {
        type: "parse_error",
        convId,
        path: transcriptPath,
        lineIndex: lineIdx,
        error: formatErrorMessage(err, "Invalid JSONL line"),
      });
      continue;
    }
    nextState = applyAntigravityObject(nextState, obj, convId, { shouldStripPrivate });
  }
  return nextState;
}

function parseAntigravityTrailingLine(state, chunk, startOffset, { convId, shouldStripPrivate }) {
  const trimmed = chunk.toString("utf8").trim();
  if (!trimmed) return state;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== "object") return state;
    const nextState = applyAntigravityObject(state, obj, convId, { shouldStripPrivate });
    return { ...nextState, nextOffset: startOffset + chunk.length };
  } catch {
    // Incomplete trailing JSON line; leave offset unadvanced until more bytes arrive.
    return state;
  }
}

function parseAntigravityChunk(initialState, chunk, startOffset, { convId, transcriptPath, shouldStripPrivate, errorSamples }) {
  if (chunk.length === 0) return initialState;
  const lastNewlineIdx = chunk.lastIndexOf(NEWLINE_BYTE);
  if (lastNewlineIdx !== -1) {
    const completeText = chunk.subarray(0, lastNewlineIdx + 1).toString("utf8");
    const nextState = parseAntigravityCompleteLines(initialState, completeText, {
      convId,
      transcriptPath,
      shouldStripPrivate,
      errorSamples,
    });
    return { ...nextState, nextOffset: startOffset + lastNewlineIdx + 1 };
  }
  return parseAntigravityTrailingLine(initialState, chunk, startOffset, { convId, shouldStripPrivate });
}

function buildAntigravitySessionRecord(convId, state) {
  return {
    id: `agy:${convId}`,
    source: "antigravity",
    title: state.firstTitle || convId,
    project: state.project,
    created_at: state.firstTs.iso,
    created_at_ms: state.firstTs.ms,
    updated_at: state.lastTs.iso,
    updated_at_ms: state.lastTs.ms,
  };
}

function buildAntigravityFileState(stat, state) {
  return {
    offset: state.nextOffset,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ino: stat.ino,
    firstTitle: state.firstTitle,
    firstTs: state.firstTs,
    ...(state.project ? { project: state.project } : {}),
  };
}

function processAntigravityEntry(ent, { brainDir, fileStates, full, shouldStripPrivate, isExcluded, errorSamples }) {
  if (!ent.isDirectory()) return { scanned: false, ioErrors: 0 };
  const convId = ent.name;
  const transcriptPath = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");

  const statRes = statAntigravityTranscript(transcriptPath, convId, errorSamples);
  if (statRes.status !== "ok") {
    return { scanned: false, ioErrors: statRes.status === "io_error" ? 1 : 0 };
  }

  const plan = resolveAntigravityResumePlan(fileStates[convId], statRes.stat, { full });
  if (plan.unchanged) return { scanned: false, ioErrors: 0 };

  const readRes = readAntigravityChunk(transcriptPath, convId, plan.startOffset, plan.bytesToRead, errorSamples);
  if (readRes.status !== "ok") return { scanned: false, ioErrors: 1 };

  const parsed = parseAntigravityChunk(plan.initialState, readRes.chunk, plan.startOffset, {
    convId,
    transcriptPath,
    shouldStripPrivate,
    errorSamples,
  });
  const includeSession = parsed.messages.length > 0 && !(parsed.project && isExcluded(parsed.project));

  return {
    scanned: true,
    convId,
    fileState: buildAntigravityFileState(statRes.stat, parsed),
    session: includeSession ? buildAntigravitySessionRecord(convId, parsed) : null,
    messages: includeSession ? parsed.messages : [],
    parseErrors: parsed.parseErrors,
    ioErrors: 0,
  };
}

function scanAntigravityBrainDir(brainDir, { fileStates, full, shouldStripPrivate, isExcluded }) {
  const nextFileStates = { ...fileStates };
  const entries = fs.readdirSync(brainDir, { withFileTypes: true });
  const pendingSessions = [];
  const pendingMessages = [];
  const errorSamples = [];
  let filesScanned = 0;
  let ioErrors = 0;
  let parseErrors = 0;

  for (const ent of entries) {
    const res = processAntigravityEntry(ent, {
      brainDir,
      fileStates,
      full,
      shouldStripPrivate,
      isExcluded,
      errorSamples,
    });
    ioErrors += res.ioErrors;
    if (!res.scanned) continue;
    filesScanned += 1;
    parseErrors += res.parseErrors;
    nextFileStates[res.convId] = res.fileState;
    if (res.session) {
      pendingSessions.push(res.session);
      appendItems(pendingMessages, res.messages);
    }
  }

  return { pendingSessions, pendingMessages, nextFileStates, filesScanned, ioErrors, parseErrors, errorSamples };
}

export function collectAntigravity(cfg, { full = false } = {}) {
  if (!isEnabled(cfg.sources?.antigravity, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...createAntigravityTelemetry() };
  }
  const brainDir = cfg.sources.antigravity.brainDir;
  if (!brainDir || !fs.existsSync(brainDir)) {
    return { ok: true, skipped: true, reason: `not found: ${brainDir}`, error: null, ...createAntigravityTelemetry() };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const fileStates = full ? {} : (getMeta(archiveDb, "cursor:antigravity") || {});
    const scan = scanAntigravityBrainDir(brainDir, { fileStates, full, shouldStripPrivate, isExcluded });
    const stats = commitCollectedBatch(
      archiveDb,
      { sessions: scan.pendingSessions, messages: scan.pendingMessages },
      {
        stripPrivateTags: shouldStripPrivate,
        cursorKey: "cursor:antigravity",
        nextCursor: scan.nextFileStates,
        shouldSaveCursor: full || scan.filesScanned > 0,
      },
    );

    return {
      ok: true,
      skipped: false,
      error: null,
      filesScanned: scan.filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
      ioErrors: scan.ioErrors,
      parseErrors: scan.parseErrors,
      errorSamples: scan.errorSamples,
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
    alma: runCollectorSafely(() => collectAlma(cfg, { full }), createAlmaTelemetry()),
    antigravity: runCollectorSafely(() => collectAntigravity(cfg, { full }), createAntigravityTelemetry()),
  };
}
