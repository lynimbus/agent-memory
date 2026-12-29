/**
 * Native L2 collector for Codex CLI (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl).
 */

import path from "node:path";

import { ingestBatch } from "../store.mjs";
import { stripSystemWrappers, toIsoAndMs } from "../utils.mjs";
import {
  collectIncrementalJsonlSource,
  discoverRecursiveJsonlFiles,
  extractExplicitExitCode,
  extractProjectFromContainers,
  extractTextBlocks,
  formatToolResultForL2,
} from "./shared.mjs";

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

function updateCodexContext(obj, state) {
  if (obj.type === "session_meta") {
    const metaId = obj.payload?.id || obj.id;
    if (typeof metaId === "string" && metaId.trim() && state.messages.length === 0) {
      state.ctx.sessionId = metaId.trim();
    }
  } else if (state.messages.length === 0) {
    const explicitSid =
      (typeof obj.session_id === "string" && obj.session_id.trim()) ||
      (typeof obj.sessionId === "string" && obj.sessionId.trim()) ||
      (typeof obj.payload?.session_id === "string" && obj.payload.session_id.trim()) ||
      null;
    if (explicitSid) state.ctx.sessionId = explicitSid;
  }

  if (!state.project) {
    state.project = extractProjectFromContainers([obj, obj.payload, obj.metadata]);
  }
  const foundModel =
    obj.payload?.model ||
    obj.payload?.info?.model ||
    (obj.type === "turn_context" ? obj.model : null);
  if (typeof foundModel === "string" && foundModel.trim()) {
    state.ctx.model = foundModel.trim();
  }
}

export function collectCodex(cfg, { full = false, ingestBatchFn = ingestBatch } = {}) {
  return collectIncrementalJsonlSource(cfg, {
    sourceName: "codex",
    dirKey: "sessionsDir",
    discoverFiles: discoverRecursiveJsonlFiles,
    createFileContext: ({ file, prev, isResumed }) => ({
      lineSeq: isResumed && Number.isInteger(prev.lineSeq) ? prev.lineSeq : 0,
      sessionId:
        isResumed && typeof prev.sessionId === "string" && prev.sessionId
          ? prev.sessionId
          : path.basename(file.filePath, ".jsonl"),
      model: isResumed && typeof prev.model === "string" ? prev.model : null,
    }),
    processRecord: (obj, state) => {
      state.ctx.lineSeq += 1;
      if (!obj || typeof obj !== "object") return [];
      updateCodexContext(obj, state);

      const parsed = parseCodexRecord(obj, {
        sessionId: state.ctx.sessionId,
        lineSeq: state.ctx.lineSeq,
        fallbackModel: state.ctx.model,
        stripPrivateTags: state.shouldStripPrivate,
      });
      if (!parsed) return [];

      const { _isEventMsg, ...msg } = parsed;
      // Deduplicate adjacent identical turn when Codex writes both response_item and event_msg.
      const lastMsg = state.messages.length > 0 ? state.messages[state.messages.length - 1] : null;
      if (lastMsg && lastMsg.role === msg.role && lastMsg.content === msg.content) {
        if (_isEventMsg || !lastMsg.model) {
          return [];
        }
      }
      return [msg];
    },
    onParseError: (ctx) => {
      ctx.lineSeq += 1;
    },
    buildSession: ({ ctx, firstTitle, project, firstTs, lastTs }) => ({
      id: `codex:${ctx.sessionId}`,
      source: "codex",
      title: firstTitle || ctx.sessionId,
      project,
      created_at: firstTs.iso,
      created_at_ms: firstTs.ms,
      updated_at: lastTs.iso,
      updated_at_ms: lastTs.ms,
    }),
    buildCursorExtra: (ctx) => ({
      lineSeq: ctx.lineSeq,
      sessionId: ctx.sessionId,
      ...(ctx.model ? { model: ctx.model } : {}),
    }),
    full,
    ingestBatchFn,
  });
}
