/**
 * Native L2 collector for Antigravity
 * (~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl).
 */

import fs from "node:fs";
import path from "node:path";

import { ingestBatch } from "../store.mjs";
import { stripSystemWrappers, toIsoAndMs } from "../utils.mjs";
import {
  collectIncrementalJsonlSource,
  extractExplicitExitCode,
  extractProjectFromContainers,
  formatToolResultForL2,
} from "./shared.mjs";

const ANTIGRAVITY_PROJECT_KEYS = [
  "project_path",
  "project",
  "cwd",
  "workspace_root",
  "workspace_path",
  "workspace",
  "working_directory",
];

function extractAntigravityProject(obj) {
  if (!obj || typeof obj !== "object") return null;
  return extractProjectFromContainers([obj, obj.metadata], ANTIGRAVITY_PROJECT_KEYS);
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
      isError: Boolean(
        obj.is_error || obj.isError || obj.status === "error" || obj.status === "failed" || obj.error,
      ),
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

function discoverAntigravityFiles(brainDir) {
  const entries = fs.readdirSync(brainDir, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const convId = ent.name;
    files.push({
      stateKey: convId,
      filePath: path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl"),
      extraErrorFields: { convId },
    });
  }
  return files;
}

export function collectAntigravity(cfg, { full = false, ingestBatchFn = ingestBatch } = {}) {
  return collectIncrementalJsonlSource(cfg, {
    sourceName: "antigravity",
    dirKey: "brainDir",
    discoverFiles: discoverAntigravityFiles,
    createFileContext: ({ file }) => ({ convId: file.stateKey }),
    processRecord: (obj, state) => {
      if (!obj || typeof obj !== "object") return [];
      if (!state.project) {
        state.project = extractAntigravityProject(obj);
      }
      const msg = parseAntigravityEvent(obj, state.ctx.convId, {
        stripPrivateTags: state.shouldStripPrivate,
      });
      return msg ? [msg] : [];
    },
    buildSession: ({ ctx, firstTitle, project, firstTs, lastTs }) => ({
      id: `agy:${ctx.convId}`,
      source: "antigravity",
      title: firstTitle || ctx.convId,
      project,
      created_at: firstTs.iso,
      created_at_ms: firstTs.ms,
      updated_at: lastTs.iso,
      updated_at_ms: lastTs.ms,
    }),
    full,
    ingestBatchFn,
  });
}
