/**
 * Lossless L2 collectors for:
 *   1. Alma (~/.config/alma/chat_threads.db)
 *   2. Antigravity (~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl)
 * (Obelisk's SQLite DB for Pi/Claude/Codex is federated directly read-only in store.mjs.)
 */

import fs from "node:fs";
import path from "node:path";

import { compileProjectMatcher, isEnabled, normalizeProjectPath } from "./config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb, withReadonlyDb } from "./store.mjs";
import { sanitizeSingleLine, stripPrivateTags, stripSystemWrappers, toIsoAndMs } from "./utils.mjs";

const ALMA_PROJECT_COLUMNS = ["project_path", "project", "workspace_path", "workspace", "working_directory", "cwd"];
const ANTIGRAVITY_PROJECT_KEYS = ["project_path", "project", "cwd", "workspace_root", "workspace_path", "workspace", "working_directory"];
const MAX_ERROR_SAMPLES = 10;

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
  if (role !== "user" && role !== "assistant") return { status: "skipped" };

  const parts = [];
  if (Array.isArray(parsed.parts)) {
    for (const p of parsed.parts) {
      if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) {
        parts.push(p.text);
      } else if (p?.type === "tool-invocation" && p.toolInvocation?.toolName) {
        const args = p.toolInvocation.args ? JSON.stringify(p.toolInvocation.args).slice(0, 300) : "";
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
  const { dbStat, walStat } = readAlmaFingerprints(dbPath);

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
        const msg = extracted.message;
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

        outMsgs.push({
          id: `alma:${r.id}`,
          session_id: `alma:${r.thread_id}`,
          source: "alma",
          role: msg.role,
          content: msg.content,
          model: msg.model,
          created_at: ts.iso,
          created_at_ms: ts.ms,
        });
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
        } else {
          const trimmed = chunk.toString("utf8").trim();
          if (trimmed) {
            try {
              const obj = JSON.parse(trimmed);
              if (obj && typeof obj === "object") {
                pushParsedObj(obj);
                nextOffset = startOffset + chunk.length;
              }
            } catch {
              // Incomplete trailing JSON line; leave offset unadvanced until more bytes arrive.
            }
          }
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
  };
}
