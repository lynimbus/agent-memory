/**
 * Lossless L2 collectors for:
 *   1. Alma (~/.config/alma/chat_threads.db)
 *   2. Antigravity (~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl)
 * (Obelisk's SQLite DB for Pi/Claude/Codex is federated directly read-only in store.mjs.)
 */

import fs from "node:fs";
import path from "node:path";

import { isEnabled } from "./config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb, withReadonlyDb } from "./store.mjs";
import { sanitizeSingleLine, stripSystemWrappers, toIsoAndMs } from "./utils.mjs";

function extractAlmaMessage(rawJson) {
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
  const text = stripSystemWrappers(parts.join("\n"));
  if (!text) return null;
  return { role, content: text, model: parsed.model || parsed.metadata?.model || null };
}

export function collectAlma(cfg, { full = false } = {}) {
  if (!isEnabled(cfg.sources?.alma, false)) return { skipped: true, reason: "disabled" };
  const dbPath = cfg.sources.alma.dbPath;
  if (!dbPath || !fs.existsSync(dbPath)) return { skipped: true, reason: `not found: ${dbPath}` };

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const cursor = full ? null : getMeta(archiveDb, "cursor:alma");

    const { sessions, messages, newCursor } = withReadonlyDb(dbPath, (roDb) => {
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
                  t.title AS thread_title, t.created_at AS thread_created_at, t.updated_at AS thread_updated_at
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
        const extracted = extractAlmaMessage(r.message);
        if (!extracted) continue;
        const ts = toIsoAndMs(r.created_at);

        if (!sessionMap.has(r.thread_id)) {
          const tc = toIsoAndMs(r.thread_created_at ?? r.created_at);
          const tu = toIsoAndMs(r.thread_updated_at ?? r.created_at);
          sessionMap.set(r.thread_id, {
            id: `alma:${r.thread_id}`,
            source: "alma",
            title: sanitizeSingleLine(r.thread_title || ""),
            project: null,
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

    const stats = ingestBatch(archiveDb, { sessions, messages });
    if (newCursor) {
      setMeta(archiveDb, "cursor:alma", newCursor);
    }
    return { skipped: false, ...stats };
  });
}

function parseAntigravityEvent(obj, convId) {
  const step = obj.step_index;
  const ts = toIsoAndMs(obj.created_at);

  if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
    const text = stripSystemWrappers(obj.content);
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
    const text = stripSystemWrappers(parts.join("\n"));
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

export function collectAntigravity(cfg, { full = false } = {}) {
  if (!isEnabled(cfg.sources?.antigravity, false)) return { skipped: true, reason: "disabled" };
  const brainDir = cfg.sources.antigravity.brainDir;
  if (!brainDir || !fs.existsSync(brainDir)) return { skipped: true, reason: `not found: ${brainDir}` };

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const fileStates = full ? {} : (getMeta(archiveDb, "cursor:antigravity") || {});
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    let totalSessions = 0;
    let totalMessages = 0;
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
      if (!full && prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
        continue;
      }

      filesScanned += 1;
      const raw = fs.readFileSync(transcriptPath, "utf8");
      const lines = raw.split(/\r?\n/);
      const messages = [];
      let firstTitle = "";
      let firstTs = null;
      let lastTs = null;

      for (const line of lines) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const msg = parseAntigravityEvent(obj, convId);
        if (!msg) continue;
        if (!firstTs) firstTs = { iso: msg.created_at, ms: msg.created_at_ms };
        lastTs = { iso: msg.created_at, ms: msg.created_at_ms };
        if (!firstTitle && msg.role === "user") {
          firstTitle = sanitizeSingleLine(msg.content).slice(0, 90);
        }
        messages.push(msg);
      }

      if (messages.length > 0) {
        const session = {
          id: `agy:${convId}`,
          source: "antigravity",
          title: firstTitle || convId,
          project: null,
          created_at: firstTs.iso,
          created_at_ms: firstTs.ms,
          updated_at: lastTs.iso,
          updated_at_ms: lastTs.ms,
        };
        const res = ingestBatch(archiveDb, { sessions: [session], messages });
        totalSessions += res.sessionsUpserted;
        totalMessages += res.messagesInserted;
      }

      fileStates[convId] = { size: stat.size, mtimeMs: stat.mtimeMs };
    }

    setMeta(archiveDb, "cursor:antigravity", fileStates);
    return { skipped: false, filesScanned, sessionsUpserted: totalSessions, messagesInserted: totalMessages };
  });
}

export function collectAll(cfg, { full = false } = {}) {
  return {
    alma: collectAlma(cfg, { full }),
    antigravity: collectAntigravity(cfg, { full }),
  };
}
