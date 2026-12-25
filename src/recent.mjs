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

import { isEnabled } from "./config.mjs";
import { createStoreApi } from "./store.mjs";
import {
  atomicWriteText,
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
    if (filterNoise && isSyntheticUserMessage(line)) continue;
    if (isLowInformationQuery(line)) continue;
    // Drop consecutive exact duplicates (e.g. retried identical prompts).
    if (cleaned.length > 0 && cleaned[cleaned.length - 1] === line) continue;
    cleaned.push(line);
  }
  return cleaned;
}

function formatHeadTailTurns(headMessage, tailMessages, { maxMsgChars, maxMsgsPerSession, omissionMarker }) {
  if (maxMsgsPerSession <= 1) {
    const head = truncateText(headMessage, maxMsgChars);
    return head ? { parts: [head], turnCount: 1 } : { parts: [], turnCount: 0 };
  }
  const head = truncateText(headMessage, maxMsgChars);
  const tail = tailMessages
    .slice(-(maxMsgsPerSession - 1))
    .map((line) => truncateText(line, maxMsgChars))
    .filter(Boolean);
  const parts = [head, omissionMarker, ...tail].filter(Boolean);
  return { parts, turnCount: (head ? 1 : 0) + tail.length };
}

function selectSessionUserMessages(rawMessages, { maxMsgChars, maxMsgsPerSession, filterNoise }) {
  const cleaned = cleanUserMessages(rawMessages, { filterNoise });
  if (cleaned.length === 0) return { parts: [], turnCount: 0 };

  if (cleaned.length > maxMsgsPerSession) {
    // Keep the opening turn (topic anchor) plus the most recent turns, marking omitted middle turns.
    const omittedCount = cleaned.length - maxMsgsPerSession;
    return formatHeadTailTurns(cleaned[0], cleaned, {
      maxMsgChars,
      maxMsgsPerSession,
      omissionMarker: `[... ${omittedCount} omitted ...]`,
    });
  }
  const parts = cleaned.map((line) => truncateText(line, maxMsgChars)).filter(Boolean);
  return { parts, turnCount: parts.length };
}

function classifySessionBatch(batch, loadedBatch, { maxMsgChars, maxMsgsPerSession, filterNoise }) {
  const prepared = [];
  const fallbackConvs = [];
  for (const conv of batch) {
    const loaded = loadedBatch.get(conv.session_id);
    if (!loaded || (!loaded.truncated && loaded.messages.length === 0)) {
      continue;
    }

    if (!loaded.truncated) {
      prepared.push({ conv, mode: "full", loaded });
      continue;
    }

    const headCleaned = cleanUserMessages(loaded.headMessages, { filterNoise });
    const tailCleaned = cleanUserMessages(loaded.tailMessages, { filterNoise });
    // Require >= maxMsgsPerSession (not maxMsgsPerSession - 1) clean tail turns so the last
    // (maxMsgsPerSession - 1) turns are guaranteed disjoint from headCleaned[0] with at least
    // one omitted middle turn, allowing us to emit `[...]` and skip full-history fallback.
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
      const { parts: userTurns, turnCount } = formatHeadTailTurns(headCleaned[0], tailCleaned, {
        maxMsgChars,
        maxMsgsPerSession,
        omissionMarker: "[...]",
      });
      prepared.push({ conv, mode: "windowed", userTurns, turnCount });
    } else {
      // Defer full-history query so all fallback sessions in this batch load in one call.
      fallbackConvs.push(conv);
      prepared.push({ conv, mode: "fallback" });
    }
  }
  return { prepared, fallbackConvs };
}

function resolveSessionTurns(item, fullBatch, { maxMsgChars, maxMsgsPerSession, filterNoise }) {
  if (item.mode === "windowed") {
    return { userTurns: item.userTurns, turnCount: item.turnCount };
  }

  const { conv } = item;
  const loaded = item.mode === "fallback" ? fullBatch.get(conv.session_id) : item.loaded;
  if (!loaded || loaded.messages.length === 0) return null;

  const firstRaw = loaded.messages[0]?.content || "";
  if (filterNoise && isNoiseSession({ title: conv.title, firstUserMessage: firstRaw })) {
    return null;
  }
  const selected = selectSessionUserMessages(loaded.messages, {
    maxMsgChars,
    maxMsgsPerSession,
    filterNoise,
  });
  return { userTurns: selected.parts, turnCount: selected.turnCount };
}

function formatRecentSessionLine(conv, userTurns) {
  const ts = formatTimestampUtc(conv.last_user_at);
  const title = sanitizeSingleLine(conv.title || "");
  const headerParts = [ts, conv.source];
  if (!isRedundantTitle(title, userTurns[0] || "")) {
    headerParts.push(truncateText(title, 48));
  }
  const line = `- [${headerParts.join(" | ")}] ${userTurns.join(MESSAGE_DELIMITER)}`;
  return { line, title };
}

export function buildRecentConversations(
  cfg,
  {
    maxSessions = cfg.recentConversations?.maxSessions ?? 40,
    maxMsgChars = cfg.recentConversations?.maxMsgChars ?? 220,
    maxMsgsPerSession = cfg.recentConversations?.maxMsgsPerSession ?? 8,
    maxTotalChars = cfg.recentConversations?.maxTotalChars ?? 10_000,
    filterNoise = cfg.recentConversations?.filterNoise ?? true,
    store = createStoreApi(cfg),
  } = {},
) {
  const allMetas = store.recentUserSessionMetadata({
    limit: Math.max(maxSessions * 4, 120),
  });
  const metas = filterNoise
    ? allMetas.filter((meta) => !isNoiseSession({ title: meta.title, firstUserMessage: "" }))
    : allMetas;
  // Fetch 2x maxMsgsPerSession turns from each edge so noise/dedupe filtering still leaves
  // >= 1 clean head turn and >= maxMsgsPerSession clean tail turns for the window fast path.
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
    const { prepared, fallbackConvs } = classifySessionBatch(batch, loadedBatch, {
      maxMsgChars,
      maxMsgsPerSession,
      filterNoise,
    });

    const fullBatch =
      fallbackConvs.length > 0 ? store.loadUserMessagesForSessions(fallbackConvs) : null;

    // Pass 2: emit formatted lines in original batch order while enforcing stop limits.
    for (const item of prepared) {
      if (entries.length >= maxSessions) {
        reachedLimit = true;
        break;
      }

      const resolved = resolveSessionTurns(item, fullBatch, {
        maxMsgChars,
        maxMsgsPerSession,
        filterNoise,
      });
      if (!resolved || resolved.userTurns.length === 0) continue;

      const { conv } = item;
      const { line, title } = formatRecentSessionLine(conv, resolved.userTurns);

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
        turn_count: resolved.turnCount,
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

export function refreshRecentConversations(
  cfg,
  {
    dryRun = false,
    maxSessions = cfg.recentConversations?.maxSessions ?? 40,
    maxMsgChars = cfg.recentConversations?.maxMsgChars ?? 220,
    maxMsgsPerSession = cfg.recentConversations?.maxMsgsPerSession ?? 8,
    maxTotalChars = cfg.recentConversations?.maxTotalChars ?? 10_000,
    filterNoise = cfg.recentConversations?.filterNoise ?? true,
  } = {},
) {
  if (!isEnabled(cfg.recentConversations)) {
    return { skipped: true, reason: "disabled", sessionCount: 0, totalChars: 0 };
  }

  const built = buildRecentConversations(cfg, {
    maxSessions,
    maxMsgChars,
    maxMsgsPerSession,
    maxTotalChars,
    filterNoise,
  });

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
