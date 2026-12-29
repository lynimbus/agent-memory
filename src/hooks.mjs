/**
 * Native editor lifecycle hook execution for Claude Code, Cursor, and Codex CLI.
 *
 * Supported events:
 *   - SessionStart: injects a compact startup memory briefing (L0 + explicit + L1 index)
 *   - UserPromptSubmit: runs recommendContext() with timeout budget & heuristic fallback
 *   - PreCompact: triggers single-source incremental archive capture before compaction
 *   - Stop: triggers single-source incremental archive capture at end of turn
 *
 * Guardrail:
 *   Hook handlers ALWAYS fail open. Malformed stdin JSON, locked archive databases,
 *   busy lock files, or recommender timeouts must never block an editor turn or exit non-zero.
 */

import { collectClaude, collectCodex, collectCursor } from "./collectors.mjs";
import { isProjectExcluded, normalizeExcludedProjects, normalizeProjectPath } from "./config.mjs";
import { recommendContext } from "./recommender.mjs";
import { buildSharedMemoryBlockWithMeta, resolveTargetMaxBytes } from "./targets.mjs";
import { withLock } from "./utils.mjs";

export const HOOK_TARGETS = Object.freeze(["claude", "cursor", "codex"]);

export const HOOK_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "Stop",
]);

const TARGET_ALIASES = Object.freeze({
  claude: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  cursor: "cursor",
  codex: "codex",
  "codex-cli": "codex",
  codexcli: "codex",
});

const EVENT_ALIASES = Object.freeze({
  sessionstart: "SessionStart",
  session_start: "SessionStart",
  "session-start": "SessionStart",
  userpromptsubmit: "UserPromptSubmit",
  user_prompt_submit: "UserPromptSubmit",
  "user-prompt-submit": "UserPromptSubmit",
  beforesubmitprompt: "UserPromptSubmit",
  before_submit_prompt: "UserPromptSubmit",
  "before-submit-prompt": "UserPromptSubmit",
  precompact: "PreCompact",
  pre_compact: "PreCompact",
  "pre-compact": "PreCompact",
  stop: "Stop",
  sessionend: "Stop",
  session_end: "Stop",
  "session-end": "Stop",
});

const MAX_STDIN_BYTES = 1024 * 1024; // 1 MiB safety cap
const DEFAULT_STDIN_TIMEOUT_MS = 1500;
const DEFAULT_HOOK_TIMEOUT_HEADROOM_MS = 1000;
const DEFAULT_RECOMMENDER_TIMEOUT_MS = 4500;

export function normalizeHookTarget(rawTarget) {
  const key = String(rawTarget ?? "").trim().toLowerCase();
  return Object.hasOwn(TARGET_ALIASES, key) ? TARGET_ALIASES[key] : null;
}

export function normalizeHookEvent(rawEvent) {
  const key = String(rawEvent ?? "").trim().toLowerCase();
  return Object.hasOwn(EVENT_ALIASES, key) ? EVENT_ALIASES[key] : null;
}

export function readStdinText(stream = process.stdin, { timeoutMs = DEFAULT_STDIN_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    if (!stream || stream.isTTY || stream.readableEnded || stream.destroyed) {
      resolve("");
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      try {
        stream.pause();
      } catch {}
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (totalBytes + buf.length > MAX_STDIN_BYTES) {
        const remaining = MAX_STDIN_BYTES - totalBytes;
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        finish();
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    };

    const onEnd = () => finish();
    const onError = () => finish();

    const timer = setTimeout(finish, Math.max(50, Number(timeoutMs) || DEFAULT_STDIN_TIMEOUT_MS));
    if (typeof timer.unref === "function") timer.unref();

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    if (typeof stream.resume === "function") {
      stream.resume();
    }
  });
}

export function parseHookPayload(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) {
    return { payload: {}, valid: true };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { payload: parsed, valid: true };
    }
    return { payload: {}, valid: false };
  } catch {
    return { payload: {}, valid: false };
  }
}

export function extractHookPayloadFields(payload) {
  const obj = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const rawPrompt =
    obj.prompt ??
    obj.user_prompt ??
    obj.userPrompt ??
    obj.message ??
    obj.input ??
    "";
  const prompt = typeof rawPrompt === "string" ? rawPrompt : "";

  const workspaceRoots = Array.isArray(obj.workspace_roots)
    ? obj.workspace_roots
    : Array.isArray(obj.workspaceRoots)
      ? obj.workspaceRoots
      : [];
  const rawCwd =
    obj.cwd ??
    obj.working_directory ??
    obj.workingDirectory ??
    (typeof workspaceRoots[0] === "string" ? workspaceRoots[0] : null) ??
    null;
  const cwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : null;

  const rawProject = obj.project ?? null;
  const project = typeof rawProject === "string" && rawProject.trim() ? rawProject.trim() : null;

  const rawSessionId =
    obj.session_id ??
    obj.sessionId ??
    obj.conversation_id ??
    obj.conversationId ??
    null;
  const sessionId =
    typeof rawSessionId === "string" && rawSessionId.trim() ? rawSessionId.trim() : null;

  return { prompt, cwd, project, sessionId };
}

export function formatHookResponse(target, event, additionalContext = "") {
  const text = typeof additionalContext === "string" ? additionalContext.trim() : "";
  if (!text) {
    return { continue: true };
  }
  if (target === "cursor") {
    return {
      continue: true,
      additional_context: text,
    };
  }
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: text,
    },
  };
}

function isHookProjectExcluded(cfg, { cwd, project }) {
  const excludedProjects = normalizeExcludedProjects(cfg?.privacy?.excludedProjects);
  if (excludedProjects.length === 0) return false;
  const cleanCwd = normalizeProjectPath(cwd) || null;
  const cleanProject = normalizeProjectPath(project) || null;
  return Boolean(
    (cleanCwd && isProjectExcluded(cleanCwd, excludedProjects)) ||
      (cleanProject && isProjectExcluded(cleanProject, excludedProjects)),
  );
}

function raceWithTimeout(promise, timeoutMs) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Hook operation timed out after ${timeoutMs}ms`);
      err.code = "ERR_HOOK_TIMEOUT";
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function runSingleSourceCapture(cfg, target, { collectors = null } = {}) {
  const map = collectors || {
    claude: collectClaude,
    cursor: collectCursor,
    codex: collectCodex,
  };
  const collectFn = map[target];
  if (typeof collectFn !== "function") {
    return null;
  }
  return collectFn(cfg, { full: false });
}

async function handleSessionStart(cfg, target, fields) {
  if (isHookProjectExcluded(cfg, fields)) {
    return formatHookResponse(target, "SessionStart", "");
  }
  const targetCfg = cfg?.targets?.[target] ?? null;
  const maxBytes = resolveTargetMaxBytes(target, targetCfg);
  const built = buildSharedMemoryBlockWithMeta(cfg, {
    profile: "compact",
    maxBytes,
  });
  return formatHookResponse(target, "SessionStart", built.text);
}

async function handleUserPromptSubmit(
  cfg,
  target,
  fields,
  { timeoutMs = null, fetchImpl = fetch, recommendFn = recommendContext } = {},
) {
  const configuredMode = cfg?.recommender?.mode ?? "auto";
  if (configuredMode === "off") {
    return formatHookResponse(target, "UserPromptSubmit", "");
  }

  const rawTimeout = Number(timeoutMs ?? cfg?.recommender?.timeoutMs);
  const recommenderTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.trunc(rawTimeout)
      : DEFAULT_RECOMMENDER_TIMEOUT_MS;
  const outerTimeoutMs = recommenderTimeoutMs + DEFAULT_HOOK_TIMEOUT_HEADROOM_MS;

  const baseOpts = {
    prompt: fields.prompt,
    cwd: fields.cwd,
    project: fields.project,
    limit: cfg?.recommender?.maxSelected,
    timeoutMs: recommenderTimeoutMs,
    fetchImpl,
  };

  let res = null;
  try {
    res = await raceWithTimeout(
      recommendFn(cfg, {
        ...baseOpts,
        mode: configuredMode,
      }),
      outerTimeoutMs,
    );
  } catch {
    if (configuredMode !== "heuristic") {
      try {
        res = await raceWithTimeout(
          recommendFn(cfg, {
            ...baseOpts,
            mode: "heuristic",
          }),
          Math.min(2000, outerTimeoutMs),
        );
      } catch {
        return formatHookResponse(target, "UserPromptSubmit", "");
      }
    } else {
      return formatHookResponse(target, "UserPromptSubmit", "");
    }
  }

  return formatHookResponse(target, "UserPromptSubmit", res?.rendered || "");
}

async function handleCaptureEvent(cfg, target, event, fields, { collectors = null } = {}) {
  if (isHookProjectExcluded(cfg, fields)) {
    return formatHookResponse(target, event, "");
  }
  try {
    await withLock(cfg.lockPath, () => runSingleSourceCapture(cfg, target, { collectors }));
  } catch {
    // Fail open if lock is busy, archive DB is locked, or collector fails.
  }
  return formatHookResponse(target, event, "");
}

/**
 * Execute a native editor lifecycle hook and return editor-compatible JSON output.
 * Always fails open with `{ continue: true }` on any invalid input or runtime error.
 */
export async function runHookEvent(
  cfg,
  {
    target,
    event,
    payload = null,
    stdinText = null,
    timeoutMs = null,
    fetchImpl = fetch,
    recommendFn = recommendContext,
    collectors = null,
  } = {},
) {
  const normalizedTarget = normalizeHookTarget(target);
  const normalizedEvent = normalizeHookEvent(event);
  if (!normalizedTarget || !normalizedEvent) {
    return { continue: true };
  }

  try {
    let resolvedPayload = payload;
    if (resolvedPayload === null || resolvedPayload === undefined) {
      const parsed = parseHookPayload(stdinText ?? "");
      if (!parsed.valid) {
        return formatHookResponse(normalizedTarget, normalizedEvent, "");
      }
      resolvedPayload = parsed.payload;
    }

    const fields = extractHookPayloadFields(resolvedPayload);

    switch (normalizedEvent) {
      case "SessionStart":
        return await handleSessionStart(cfg, normalizedTarget, fields);
      case "UserPromptSubmit":
        return await handleUserPromptSubmit(cfg, normalizedTarget, fields, {
          timeoutMs,
          fetchImpl,
          recommendFn,
        });
      case "PreCompact":
      case "Stop":
        return await handleCaptureEvent(cfg, normalizedTarget, normalizedEvent, fields, {
          collectors,
        });
      default:
        return formatHookResponse(normalizedTarget, normalizedEvent, "");
    }
  } catch {
    return { continue: true };
  }
}
