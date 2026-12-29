/**
 * Native L2 collector for Alma (~/.config/alma/chat_threads.db).
 */

import fs from "node:fs";

import { compileProjectMatcher, isEnabled, normalizeProjectPath } from "../config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb, withReadonlyDb } from "../store.mjs";
import { sanitizeSingleLine, stripPrivateTags, stripSystemWrappers, toIsoAndMs } from "../utils.mjs";
import {
  extractExplicitExitCode,
  formatErrorMessage,
  formatToolResultForL2,
  pushErrorSample,
  readDbFingerprints,
  sameStatFingerprint,
} from "./shared.mjs";

const ALMA_PROJECT_COLUMNS = ["project_path", "project", "workspace_path", "workspace", "working_directory", "cwd"];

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

function appendAlmaToolMessage(toolMessages, rawResult, opts, idCandidate) {
  const formatted = formatToolResultForL2(rawResult, opts);
  if (!formatted) return;
  toolMessages.push({
    role: "tool",
    content: formatted,
    model: null,
    suffix: idCandidate ? `:tool:${idCandidate}` : `:tool:${toolMessages.length}`,
  });
}

function collectAlmaParts(parsed, shouldStripPrivate) {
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
          appendAlmaToolMessage(
            toolMessages,
            ti.result ?? ti.output ?? ti.error,
            {
              toolName: ti.toolName,
              isError: Boolean(
                ti.isError ||
                  ti.is_error ||
                  ti.error ||
                  (ti.result && typeof ti.result === "object" && (ti.result.isError || ti.result.is_error)),
              ),
              exitCode: extractExplicitExitCode(ti) ?? extractExplicitExitCode(ti.result),
              source: "alma",
              stripPrivateTags: shouldStripPrivate,
            },
            ti.toolCallId,
          );
        }
      } else if (p?.type === "tool-result" || p?.type === "tool_result") {
        appendAlmaToolMessage(
          toolMessages,
          p.result ?? p.output ?? p.content ?? p.error,
          {
            toolName: p.toolName || p.name || null,
            isError: Boolean(p.isError || p.is_error || p.error),
            exitCode: extractExplicitExitCode(p),
            source: "alma",
            stripPrivateTags: shouldStripPrivate,
          },
          p.toolCallId || p.tool_use_id,
        );
      }
    }
  } else if (typeof parsed.content === "string") {
    parts.push(parsed.content);
  } else if (Array.isArray(parsed.content)) {
    for (const item of parsed.content) {
      if (typeof item?.text === "string" && item.text.trim()) {
        parts.push(item.text);
      } else if (item?.type === "tool_result" || item?.type === "tool-result") {
        appendAlmaToolMessage(
          toolMessages,
          item.content ?? item.result ?? item.output ?? item.error,
          {
            toolName: item.name || item.toolName || null,
            isError: Boolean(item.is_error || item.isError || item.error),
            exitCode: extractExplicitExitCode(item),
            source: "alma",
            stripPrivateTags: shouldStripPrivate,
          },
          item.tool_use_id,
        );
      }
    }
  }

  return { parts, toolMessages };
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

  const { parts, toolMessages } = collectAlmaParts(parsed, shouldStripPrivate);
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

function queryAlmaRows(roDb, cursor) {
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

function readAlmaBatch(roDb, { cursor, shouldStripPrivate, isExcluded }) {
  const rows = queryAlmaRows(roDb, cursor);
  const sessionMap = new Map();
  const outMsgs = [];
  const samples = [];
  let parseErrors = 0;
  let skippedRows = 0;
  let lastRowCursor =
    cursor?.created_at && cursor?.id
      ? { created_at: cursor.created_at, id: cursor.id }
      : null;

  for (const r of rows) {
    lastRowCursor = { created_at: r.created_at, id: r.id };
    const threadProject = normalizeProjectPath(r.thread_project) || null;
    if (threadProject && isExcluded(threadProject)) {
      skippedRows += 1;
      continue;
    }

    const extracted = extractAlmaMessage(r.message, { stripPrivateTags: shouldStripPrivate });
    if (extracted.status === "parse_error") {
      parseErrors += 1;
      pushErrorSample(samples, {
        type: "parse_error",
        id: r.id,
        threadId: r.thread_id,
        error: extracted.error,
      });
      continue;
    }
    if (extracted.status !== "ok") {
      skippedRows += 1;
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
    parseErrors,
    skippedRows,
    errorSamples: samples,
  };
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

    const { sessions, messages, newRowCursor, parseErrors, skippedRows, errorSamples } = withReadonlyDb(
      dbPath,
      (roDb) => readAlmaBatch(roDb, { cursor, shouldStripPrivate, isExcluded }),
    );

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
