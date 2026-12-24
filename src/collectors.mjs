/**
 * Lossless L2 collectors for:
 *   1. Alma (~/.config/alma/chat_threads.db)
 *   2. Antigravity (~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl)
 * (Obelisk's SQLite DB for Pi/Claude/Codex is federated directly read-only in store.mjs.)
 */

import fs from "node:fs";
import path from "node:path";

import { compileProjectMatcher, isEnabled } from "./config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb, withReadonlyDb } from "./store.mjs";
import { sanitizeSingleLine, stripPrivateTags, stripSystemWrappers, toIsoAndMs } from "./utils.mjs";

const ALMA_PROJECT_COLUMNS = ["project_path", "project", "workspace_path", "cwd"];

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
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const role = parsed.role;
  if (role !== "user" && role !== "assistant") return null;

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
  const text = stripSystemWrappers(parts.join("\n"), { stripPrivateTags: shouldStripPrivate });
  if (!text) return null;
  return { role, content: text, model: parsed.model || parsed.metadata?.model || null };
}

export function collectAlma(cfg, { full = false } = {}) {
  if (!isEnabled(cfg.sources?.alma, false)) return { skipped: true, reason: "disabled" };
  const dbPath = cfg.sources.alma.dbPath;
  if (!dbPath || !fs.existsSync(dbPath)) return { skipped: true, reason: `not found: ${dbPath}` };

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const cursor = full ? null : getMeta(archiveDb, "cursor:alma");

    const { sessions, messages, newCursor } = withReadonlyDb(dbPath, (roDb) => {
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
      let lastCursor = cursor;

      for (const r of rows) {
        lastCursor = { created_at: r.created_at, id: r.id };
        const threadProject =
          typeof r.thread_project === "string" && r.thread_project.trim() ? r.thread_project.trim() : null;
        if (threadProject && isExcluded(threadProject)) continue;

        const extracted = extractAlmaMessage(r.message, { stripPrivateTags: shouldStripPrivate });
        if (!extracted) continue;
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
          role: extracted.role,
          content: extracted.content,
          model: extracted.model,
          created_at: ts.iso,
          created_at_ms: ts.ms,
        });
      }

      return { sessions: [...sessionMap.values()], messages: outMsgs, newCursor: lastCursor };
    });

    const stats = ingestBatch(archiveDb, { sessions, messages }, { stripPrivateTags: shouldStripPrivate });
    if (newCursor) {
      setMeta(archiveDb, "cursor:alma", newCursor);
    }
    return { skipped: false, ...stats };
  });
}

function extractAntigravityProject(obj) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of ["project_path", "project", "cwd", "workspace_root", "workspace"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return null;
}

function parseAntigravityEvent(obj, convId, { stripPrivateTags: shouldStripPrivate = true } = {}) {
  const step = obj.step_index;
  const ts = toIsoAndMs(obj.created_at);

  if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
    const text = stripSystemWrappers(obj.content, { stripPrivateTags: shouldStripPrivate });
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
    const text = stripSystemWrappers(parts.join("\n"), { stripPrivateTags: shouldStripPrivate });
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

export function collectAntigravity(cfg, { full = false } = {}) {
  if (!isEnabled(cfg.sources?.antigravity, false)) return { skipped: true, reason: "disabled" };
  const brainDir = cfg.sources.antigravity.brainDir;
  if (!brainDir || !fs.existsSync(brainDir)) return { skipped: true, reason: `not found: ${brainDir}` };

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const fileStates = full ? {} : (getMeta(archiveDb, "cursor:antigravity") || {});
    const nextFileStates = { ...fileStates };
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    const pendingSessions = [];
    const pendingMessages = [];
    let filesScanned = 0;

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const convId = ent.name;
      const transcriptPath = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(transcriptPath)) continue;

      let stat;
      try {
        stat = fs.statSync(transcriptPath);
      } catch {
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
      } catch {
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
        canResume && startOffset > 0 && typeof prev.project === "string" && prev.project.trim()
          ? prev.project.trim()
          : null;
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
          for (const line of lines) {
            if (!line.trim()) continue;
            let obj;
            try {
              obj = JSON.parse(line);
            } catch {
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
        ? ingestBatch(
            archiveDb,
            { sessions: pendingSessions, messages: pendingMessages },
            { stripPrivateTags: shouldStripPrivate },
          )
        : { sessionsUpserted: 0, messagesInserted: 0 };

    if (full || filesScanned > 0) {
      setMeta(archiveDb, "cursor:antigravity", nextFileStates);
    }

    return {
      skipped: false,
      filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
    };
  });
}

export function collectAll(cfg, { full = false } = {}) {
  return {
    alma: collectAlma(cfg, { full }),
    antigravity: collectAntigravity(cfg, { full }),
  };
}
