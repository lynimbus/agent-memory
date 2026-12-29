/**
 * L0.5 Recent Conversations builder (inspired by ChatGPT Dreaming V3).
 * Deterministically extracts ONLY user messages from the ~40 most recent
 * cross-agent conversations (discarding verbose assistant replies), truncates
 * long messages (~100 tokens / 220 chars), joins turns per session with `||||`,
 * and orders sessions in reverse chronological order (newest first).
 *
 * Zero-LLM cost: refreshed automatically on every `archive` / `sync` run.
 */

import fs from "node:fs";

import { isEnabled, isProjectExcluded, normalizeProjectPath } from "./config.mjs";
import { DEFAULT_LANGUAGE, formatOmittedTurnsMarker } from "./i18n.mjs";
import { createStoreApi } from "./store.mjs";
import {
  atomicWriteText,
  isDispatchTemplateMessage,
  isLowInformationQuery,
  isNoiseSession,
  isSyntheticUserMessage,
  safeChmodSync,
  sanitizeSingleLine,
  truncateText,
} from "./utils.mjs";

export const MESSAGE_DELIMITER = " |||| ";

function normalizeForTitleCompare(text) {
  return sanitizeSingleLine(text)
    .replace(/[…\.]+$/g, "")
    .toLowerCase();
}

function isRedundantTitle(title, firstMessage) {
  const t = normalizeForTitleCompare(title);
  if (!t || t === "(untitled)") return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
  const m = normalizeForTitleCompare(firstMessage);
  if (!m) return false;
  if (t === m) return true;
  // Require >= 6 chars to avoid false-positive prefix matches on very short titles.
  if (t.length >= 6 && m.startsWith(t)) return true;
  // Match client auto-titles truncated from the opening sentence (24-char prefix, min 10 chars).
  const prefix = t.slice(0, 24);
  return prefix.length >= 10 && m.startsWith(prefix);
}

function formatTimestampUtc(iso) {
  const s = String(iso || "");
  if (s.length >= 16) return `${s.slice(0, 10)} ${s.slice(11, 16)} UTC`;
  return s.slice(0, 10) || "unknown";
}

const SESSION_BATCH_SIZE = 16;

function cleanUserMessages(rawMessages, { filterNoise }) {
  const cleaned = [];
  for (const m of rawMessages) {
    const line = sanitizeSingleLine(m.content).replace(/\s*\|{4,}\s*/g, " | ").trim();
    if (!line) continue;
    if (filterNoise && (isSyntheticUserMessage(line) || isDispatchTemplateMessage(line))) continue;
    if (isLowInformationQuery(line)) continue;
    // Drop consecutive exact duplicates (e.g. retried identical prompts).
    if (cleaned.length > 0 && cleaned[cleaned.length - 1] === line) continue;
    cleaned.push(line);
  }
  return cleaned;
}

function selectSessionUserMessages(
  rawMessages,
  { maxMsgChars, maxMsgsPerSession, filterNoise, language = DEFAULT_LANGUAGE },
) {
  const cleaned = cleanUserMessages(rawMessages, { filterNoise });
  if (cleaned.length === 0) return { parts: [], turnCount: 0 };

  if (cleaned.length > maxMsgsPerSession) {
    if (maxMsgsPerSession <= 1) {
      const head = truncateText(cleaned[0], maxMsgChars);
      return head ? { parts: [head], turnCount: 1 } : { parts: [], turnCount: 0 };
    }
    // Keep the opening turn (topic anchor) plus the most recent turns, marking omitted middle turns.
    const omittedCount = cleaned.length - maxMsgsPerSession;
    const head = truncateText(cleaned[0], maxMsgChars);
    const tail = cleaned
      .slice(-(maxMsgsPerSession - 1))
      .map((line) => truncateText(line, maxMsgChars))
      .filter(Boolean);
    const parts = [head, formatOmittedTurnsMarker(omittedCount, language), ...tail].filter(Boolean);
    return { parts, turnCount: (head ? 1 : 0) + tail.length };
  }
  const parts = cleaned.map((line) => truncateText(line, maxMsgChars)).filter(Boolean);
  return { parts, turnCount: parts.length };
}

function resolveRecentProjectFilter({ project = null, cwd = null, allowAncestor = undefined } = {}) {
  const normProject = normalizeProjectPath(project);
  if (normProject) {
    return {
      project: normProject,
      allowAncestor: Boolean(allowAncestor),
    };
  }
  const normCwd = normalizeProjectPath(cwd);
  if (normCwd) {
    return {
      project: normCwd,
      allowAncestor: allowAncestor !== undefined ? Boolean(allowAncestor) : true,
    };
  }
  return {
    project: null,
    allowAncestor: false,
  };
}

export function buildRecentConversations(
  cfg,
  {
    maxSessions = cfg.recentConversations?.maxSessions ?? 40,
    maxMsgChars = cfg.recentConversations?.maxMsgChars ?? 220,
    maxMsgsPerSession = cfg.recentConversations?.maxMsgsPerSession ?? 5,
    maxTotalChars = cfg.recentConversations?.maxTotalChars ?? 4500,
    filterNoise = cfg.recentConversations?.filterNoise ?? true,
    language = cfg?.language ?? DEFAULT_LANGUAGE,
    project = null,
    cwd = null,
    allowAncestor = undefined,
    store = createStoreApi(cfg),
  } = {},
) {
  const scope = resolveRecentProjectFilter({ project, cwd, allowAncestor });
  if (scope.project && isProjectExcluded(scope.project, cfg?.privacy?.excludedProjects)) {
    return {
      markdown: "",
      sessionCount: 0,
      totalChars: 0,
      entries: [],
    };
  }
  const allMetas = store.recentUserSessionMetadata({
    limit: Math.max(maxSessions * 4, 120),
    ...(scope.project ? { project: scope.project, allowAncestor: scope.allowAncestor } : {}),
  });
  const metas = filterNoise
    ? allMetas.filter((meta) => !isNoiseSession({ title: meta.title, firstUserMessage: "" }))
    : allMetas;
  const edgeTurnLimit = Math.max(1, maxMsgsPerSession * 2);

  const entries = [];
  const lines = [];
  let totalChars = 0;
  let reachedLimit = false;

  for (
    let offset = 0;
    offset < metas.length && !reachedLimit && entries.length < maxSessions;
    offset += SESSION_BATCH_SIZE
  ) {
    const batch = metas.slice(offset, offset + SESSION_BATCH_SIZE);
    const loadedBatch = store.loadUserMessagesForSessions(batch, { edgeTurnLimit });

    // Pass 1: classify each session in the batch and collect sessions needing full-history fallback.
    const prepared = [];
    const fallbackConvs = [];
    for (const conv of batch) {
      const loaded = loadedBatch.get(conv.session_id);
      if (!loaded || (!loaded.truncated && loaded.messages.length === 0)) {
        continue;
      }

      if (loaded.truncated) {
        const headCleaned = cleanUserMessages(loaded.headMessages, { filterNoise });
        const tailCleaned = cleanUserMessages(loaded.tailMessages, { filterNoise });
        if (
          maxMsgsPerSession >= 2 &&
          loaded.headMessages.length > 0 &&
          headCleaned.length >= 1 &&
          tailCleaned.length >= maxMsgsPerSession
        ) {
          const firstRaw = loaded.headMessages[0].content;
          if (filterNoise && isNoiseSession({ title: conv.title, firstUserMessage: firstRaw })) {
            continue;
          }
          const head = truncateText(headCleaned[0], maxMsgChars);
          const tail = tailCleaned
            .slice(-(maxMsgsPerSession - 1))
            .map((line) => truncateText(line, maxMsgChars))
            .filter(Boolean);
          const userTurns = [head, "[...]", ...tail].filter(Boolean);
          const turnCount = (head ? 1 : 0) + tail.length;
          prepared.push({ conv, mode: "windowed", userTurns, turnCount });
        } else {
          // Defer full-history query so all fallback sessions in this batch load in one call.
          fallbackConvs.push(conv);
          prepared.push({ conv, mode: "fallback" });
        }
      } else {
        prepared.push({ conv, mode: "full", loaded });
      }
    }

    const fullBatch =
      fallbackConvs.length > 0 ? store.loadUserMessagesForSessions(fallbackConvs) : null;

    // Pass 2: emit formatted lines in original batch order while enforcing stop limits.
    for (const item of prepared) {
      if (entries.length >= maxSessions) {
        reachedLimit = true;
        break;
      }

      const { conv } = item;
      let userTurns = null;
      let turnCount = 0;

      if (item.mode === "windowed") {
        userTurns = item.userTurns;
        turnCount = item.turnCount;
      } else {
        const loaded = item.mode === "fallback" ? fullBatch.get(conv.session_id) : item.loaded;
        if (!loaded || loaded.messages.length === 0) continue;

        const firstRaw = loaded.messages[0]?.content || "";
        if (filterNoise && isNoiseSession({ title: conv.title, firstUserMessage: firstRaw })) {
          continue;
        }
        const selected = selectSessionUserMessages(loaded.messages, {
          maxMsgChars,
          maxMsgsPerSession,
          filterNoise,
          language,
        });
        userTurns = selected.parts;
        turnCount = selected.turnCount;
      }

      if (userTurns.length === 0) continue;

      const ts = formatTimestampUtc(conv.last_user_at);
      const title = sanitizeSingleLine(conv.title || "");
      const headerParts = [ts, conv.source];
      if (!isRedundantTitle(title, userTurns[0] || "")) {
        headerParts.push(truncateText(title, 48));
      }
      const line = `- [${headerParts.join(" | ")}] ${userTurns.join(MESSAGE_DELIMITER)}`;

      const addedLen = line.length + (lines.length > 0 ? 1 : 0);
      if (totalChars + addedLen > maxTotalChars && lines.length > 0) {
        reachedLimit = true;
        break;
      }

      lines.push(line);
      totalChars += addedLen;
      entries.push({
        session_id: conv.session_id,
        source: conv.source,
        title,
        last_user_at: conv.last_user_at,
        turn_count: turnCount,
      });
    }
  }

  const markdown = lines.join("\n");
  return {
    markdown,
    sessionCount: entries.length,
    totalChars: markdown.length,
    entries,
  };
}

export function readRecentConversations(cfg) {
  if (!cfg.recentMdPath || !fs.existsSync(cfg.recentMdPath)) return "";
  return fs.readFileSync(cfg.recentMdPath, "utf8").trim();
}

export function refreshRecentConversations(cfg, { dryRun = false, ...buildOpts } = {}) {
  if (!isEnabled(cfg.recentConversations)) {
    return { skipped: true, reason: "disabled", sessionCount: 0, totalChars: 0 };
  }

  const built = buildRecentConversations(cfg, buildOpts);

  if (dryRun) {
    return {
      dryRun: true,
      skipped: false,
      sessionCount: built.sessionCount,
      totalChars: built.totalChars,
      markdown: built.markdown,
    };
  }

  const next = built.markdown ? `${built.markdown}\n` : "";
  const prev = fs.existsSync(cfg.recentMdPath) ? fs.readFileSync(cfg.recentMdPath, "utf8") : null;
  const changed = prev !== next;
  if (changed) {
    atomicWriteText(cfg.recentMdPath, next);
  } else if (fs.existsSync(cfg.recentMdPath)) {
    safeChmodSync(cfg.recentMdPath, 0o600);
  }

  return {
    skipped: false,
    changed,
    path: cfg.recentMdPath,
    sessionCount: built.sessionCount,
    totalChars: built.totalChars,
  };
}
