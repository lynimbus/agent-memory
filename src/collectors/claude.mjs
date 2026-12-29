/**
 * Native L2 collector for Claude Code (~/.claude/projects/<project>/<session>.jsonl).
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

export function collectClaude(cfg, { full = false, ingestBatchFn = ingestBatch } = {}) {
  return collectIncrementalJsonlSource(cfg, {
    sourceName: "claude",
    dirKey: "projectsDir",
    discoverFiles: discoverRecursiveJsonlFiles,
    createFileContext: ({ file, prev, isResumed }) => ({
      lineSeq: isResumed && Number.isInteger(prev.lineSeq) ? prev.lineSeq : 0,
      sessionId:
        isResumed && typeof prev.sessionId === "string" && prev.sessionId
          ? prev.sessionId
          : path.basename(file.filePath, ".jsonl"),
    }),
    processRecord: (obj, state) => {
      state.ctx.lineSeq += 1;
      if (!obj || typeof obj !== "object") return [];
      const explicitSid =
        typeof obj.sessionId === "string" && obj.sessionId.trim()
          ? obj.sessionId.trim()
          : typeof obj.session_id === "string" && obj.session_id.trim()
            ? obj.session_id.trim()
            : null;
      if (explicitSid && state.messages.length === 0) {
        state.ctx.sessionId = explicitSid;
      }
      if (!state.project) {
        state.project = extractProjectFromContainers([obj, obj.metadata]);
      }
      return parseClaudeRecords(obj, {
        sessionId: state.ctx.sessionId,
        lineSeq: state.ctx.lineSeq,
        stripPrivateTags: state.shouldStripPrivate,
      });
    },
    onParseError: (ctx) => {
      ctx.lineSeq += 1;
    },
    buildSession: ({ ctx, firstTitle, project, firstTs, lastTs }) => ({
      id: `claude:${ctx.sessionId}`,
      source: "claude",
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
    }),
    full,
    ingestBatchFn,
  });
}
