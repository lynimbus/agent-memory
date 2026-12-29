/**
 * L0 + L1 Offline Dreaming v3 Synthesizer.
 * Periodically consolidates recent cross-agent conversations into two human-readable,
 * Git-versioned Markdown files:
 *   - MEMORY.md (L0): Holistic evolving user profile, preferences, active projects/decisions,
 *                     and rolling 72h working state (contradictions reconciled, timelines updated).
 *   - INDEX.md  (L1): Compact topic/project directory with dates & session_id pointers to L2.
 * Re-exports Git memory repository helpers from `./memory-repo.mjs` for backward compatibility.
 */

import {
  buildDreamingUserPrompt,
  DEFAULT_LANGUAGE,
  formatMarkdownTruncationFooter,
  getDreamingSystemPrompt,
} from "./i18n.mjs";
import { callOpenAiJsonChat } from "./llm.mjs";
import {
  commitMemoryRepo,
  ensureMemoryRepo,
  getHeadCommit,
  getLatestCommitTimestampMs,
  readCurrentMemory,
} from "./memory-repo.mjs";
import { createStoreApi } from "./store.mjs";
import {
  atomicWriteText,
  isNoiseSession,
  isSyntheticUserMessage,
  sanitizeSingleLine,
  truncateText,
} from "./utils.mjs";

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const DEFAULT_RECENT_MESSAGE_LIMIT = 400;
const DEFAULT_MAX_ASSISTANT_CHARS = 450;
const DEFAULT_EXPLICIT_MEMORY_LIMIT = 200;
const DEFAULT_RECENT_FORGOTTEN_DAYS = 30;
const DEFAULT_RECENT_FORGOTTEN_LIMIT = 25;

export {
  commitMemoryRepo,
  ensureMemoryRepo,
  getHeadCommit,
  getHistory,
  previewRollbackMemory,
  readCurrentMemory,
  rollbackMemory,
} from "./memory-repo.mjs";

function compactAssistantContent(content, maxChars) {
  const lines = String(content ?? "").split(/\r?\n/);
  const textLines = [];
  const tools = [];
  for (const line of lines) {
    const m = /^\[tool:([^\]]+)\]/.exec(line.trim());
    if (m) {
      tools.push(m[1]);
    } else if (line.trim()) {
      textLines.push(line);
    }
  }
  const parts = [];
  if (textLines.length > 0) parts.push(textLines.join("\n"));
  if (tools.length > 0) {
    const uniq = [...new Set(tools)].slice(0, 6);
    parts.push(`[tools: ${uniq.join(", ")}${tools.length > uniq.length ? ` (total ${tools.length})` : ""}]`);
  }
  return truncateText(parts.join("\n"), maxChars);
}

function getMessageTimestampMs(message) {
  if (typeof message?.created_at_ms === "number" && Number.isFinite(message.created_at_ms)) {
    return message.created_at_ms;
  }
  const parsed = Date.parse(String(message?.created_at ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function trimSingleSessionBlockToBudget(header, turnLines, budget) {
  const keptReversed = [];
  let usedChars = header.length;
  for (let i = turnLines.length - 1; i >= 0; i -= 1) {
    const line = turnLines[i];
    const nextUsed = usedChars + 1 + line.length;
    if (nextUsed > budget) {
      if (keptReversed.length === 0) {
        if (budget > header.length + 1) {
          keptReversed.push(truncateText(line, budget - header.length - 1));
        } else {
          return truncateText(`${header}\n${line}`, budget);
        }
      }
      break;
    }
    keptReversed.push(line);
    usedChars = nextUsed;
  }
  keptReversed.reverse();
  return [header, ...keptReversed].join("\n");
}

export function formatTranscriptForDreaming(
  messages,
  { maxInputChars = 32_000, maxMsgChars = 1200, maxAssistantChars = DEFAULT_MAX_ASSISTANT_CHARS } = {},
) {
  const budget = Math.max(1, Number(maxInputChars) || 32_000);
  const bySession = new Map();
  for (const m of messages || []) {
    let arr = bySession.get(m.session_id);
    if (!arr) {
      arr = [];
      bySession.set(m.session_id, arr);
    }
    arr.push(m);
  }

  const eligibleSessions = [];
  let orderIndex = 0;
  for (const [sid, rawList] of bySession.entries()) {
    const list = [...rawList].sort((a, b) => getMessageTimestampMs(a) - getMessageTimestampMs(b));
    const first = list[0];
    const firstUser = list.find((m) => m.role === "user" && !isSyntheticUserMessage(m.content));
    if (!firstUser) continue;
    if (isNoiseSession({ title: first.session_title, firstUserMessage: firstUser.content })) {
      continue;
    }

    const header = `### [${first.source} | ${sid}] ${first.session_title || "(untitled)"}`;
    const turnLines = [];
    let latestTsMs = -Infinity;
    for (const m of list) {
      if (m.role === "tool") continue;
      if (m.role === "user" && isSyntheticUserMessage(m.content)) continue;
      const date = String(m.created_at || "").slice(0, 16).replace("T", " ");
      const body =
        m.role === "user"
          ? truncateText(m.content, maxMsgChars)
          : compactAssistantContent(m.content, Math.min(maxMsgChars, maxAssistantChars));
      if (!body) continue;
      turnLines.push(`[${date}] ${m.role}: ${body}`);
      const ts = getMessageTimestampMs(m);
      if (ts > latestTsMs) latestTsMs = ts;
    }
    if (turnLines.length === 0) continue;

    eligibleSessions.push({
      sid,
      header,
      turnLines,
      block: [header, ...turnLines].join("\n"),
      latestTsMs: Number.isFinite(latestTsMs) ? latestTsMs : 0,
      orderIndex,
    });
    orderIndex += 1;
  }

  if (eligibleSessions.length === 0) {
    return {
      transcript: "",
      includedSessionCount: 0,
      omittedSessionCount: 0,
      truncated: false,
    };
  }

  const byRecencyDesc = [...eligibleSessions].sort(
    (a, b) => b.latestTsMs - a.latestTsMs || b.orderIndex - a.orderIndex,
  );

  const selected = [];
  let totalChars = 0;
  let truncated = false;

  for (const session of byRecencyDesc) {
    const sep = selected.length > 0 ? 2 : 0;
    if (totalChars + sep + session.block.length <= budget) {
      selected.push(session);
      totalChars += sep + session.block.length;
      continue;
    }

    truncated = true;
    if (selected.length === 0) {
      const trimmedBlock = trimSingleSessionBlockToBudget(session.header, session.turnLines, budget);
      selected.push({ ...session, block: trimmedBlock });
      totalChars = trimmedBlock.length;
    }
    break;
  }

  const omittedSessionCount = eligibleSessions.length - selected.length;
  if (omittedSessionCount > 0) {
    truncated = true;
  }

  selected.sort((a, b) => a.latestTsMs - b.latestTsMs || a.orderIndex - b.orderIndex);

  return {
    transcript: selected.map((s) => s.block).join("\n\n"),
    includedSessionCount: selected.length,
    omittedSessionCount,
    truncated,
  };
}

function formatExplicitConstraints(items, { includeForgottenAt = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) return "";
  return items
    .map((m) => {
      const tags = [m.id];
      if (m.category) tags.push(sanitizeSingleLine(m.category));
      if (m.project) tags.push(`project:${sanitizeSingleLine(m.project)}`);
      if (includeForgottenAt && m.forgotten_at) tags.push(`forgotten:${String(m.forgotten_at).slice(0, 10)}`);
      return `- [${tags.join(" | ")}] ${sanitizeSingleLine(m.content)}`;
    })
    .join("\n");
}

/**
 * Hard character-budget cap for L0 (MEMORY.md) and L1 (INDEX.md).
 * Cuts cleanly at line boundaries from the end so Markdown structure remains intact.
 */
export function enforceMarkdownCharCap(text, maxChars, { language = DEFAULT_LANGUAGE } = {}) {
  const src = String(text ?? "").trim();
  const limit = Number(maxChars);
  if (!src || !Number.isFinite(limit) || limit <= 0) {
    return { text: src, truncated: false, originalChars: src.length };
  }
  const cap = Math.floor(limit);
  if (src.length <= cap) {
    return { text: src, truncated: false, originalChars: src.length };
  }

  const footer = formatMarkdownTruncationFooter(language, "budget");
  const lines = src.split("\n");
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const nextUsed = used + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextUsed > cap) break;
    kept.push(line);
    used = nextUsed;
  }

  if (kept.length === 0) {
    const bodyBudget = cap - (footer.length + 1);
    if (bodyBudget > 16) {
      const sliced = `${src.slice(0, bodyBudget).trimEnd()}\n${footer}`;
      return { text: sliced.slice(0, cap).trimEnd(), truncated: true, originalChars: src.length };
    }
    return { text: src.slice(0, cap).trimEnd(), truncated: true, originalChars: src.length };
  }

  // Reserve space for truncation footer by trimming trailing lines if needed.
  while (kept.length > 0 && used + 1 + footer.length > cap) {
    const removed = kept.pop();
    used -= removed.length + (kept.length > 0 ? 1 : 0);
  }
  // Drop orphaned trailing heading left behind after cutting its items.
  while (kept.length > 1 && /^#{1,6}\s/.test(kept[kept.length - 1].trim())) {
    const removed = kept.pop();
    used -= removed.length + (kept.length > 0 ? 1 : 0);
  }
  if (kept.length > 0 && used + 1 + footer.length <= cap) {
    kept.push(footer);
    return { text: kept.join("\n").slice(0, cap).trimEnd(), truncated: true, originalChars: src.length };
  }
  if (kept.length === 0) {
    const bodyBudget = Math.max(0, cap - (footer.length + 1));
    const fallback = bodyBudget > 16 ? `${src.slice(0, bodyBudget).trimEnd()}\n${footer}` : src.slice(0, cap);
    return { text: fallback.slice(0, cap).trimEnd(), truncated: true, originalChars: src.length };
  }
  return { text: kept.join("\n").slice(0, cap).trimEnd(), truncated: true, originalChars: src.length };
}

function validateDreamingOutput(
  result,
  { prevMemoryMd = "", prevIndexMd = "", maxMemoryChars = null, maxIndexChars = null, language = DEFAULT_LANGUAGE } = {},
) {
  if (typeof result?.memory_md !== "string" || typeof result?.index_md !== "string") {
    throw new Error("Dreaming response must contain string fields memory_md and index_md");
  }
  const rawMemoryMd = result.memory_md.trim();
  const rawIndexMd = result.index_md.trim();
  const existingMemory = String(prevMemoryMd ?? "").trim();
  const existingIndex = String(prevIndexMd ?? "").trim();

  if (existingMemory && !rawMemoryMd) {
    throw new Error(
      "Refusing to overwrite non-empty MEMORY.md with empty dreaming output. Check your dreaming model/prompt or run `agent-memory dream --dry-run`.",
    );
  }
  if (existingIndex && !rawIndexMd) {
    throw new Error(
      "Refusing to overwrite non-empty INDEX.md with empty dreaming output. Check your dreaming model/prompt or run `agent-memory dream --dry-run`.",
    );
  }

  const cappedMemory = enforceMarkdownCharCap(rawMemoryMd, maxMemoryChars, { language });
  const cappedIndex = enforceMarkdownCharCap(rawIndexMd, maxIndexChars, { language });

  return {
    memory_md: cappedMemory.text,
    index_md: cappedIndex.text,
    memoryTruncated: cappedMemory.truncated,
    indexTruncated: cappedIndex.truncated,
    summary: sanitizeSingleLine(result.summary || "dreaming synthesis"),
  };
}

export async function callDreamingLlm(
  {
    memoryMd,
    indexMd,
    transcript,
    explicitMemories = [],
    forgottenMemories = [],
    nowIso,
    maxMemoryChars,
    maxIndexChars,
    language = DEFAULT_LANGUAGE,
  },
  { apiUrl, apiKey, model, timeoutMs = 120_000, fetchImpl = fetch },
) {
  const explicitBlock = formatExplicitConstraints(explicitMemories);
  const forgottenBlock = formatExplicitConstraints(forgottenMemories, { includeForgottenAt: true });

  const systemPrompt = getDreamingSystemPrompt(language);
  const nowMs = Date.parse(String(nowIso ?? ""));
  const staleCutoffDate = Number.isFinite(nowMs)
    ? new Date(nowMs - 7 * MS_PER_DAY).toISOString().slice(0, 10)
    : null;
  const userPrompt = buildDreamingUserPrompt(
    {
      nowIso,
      staleCutoffDate,
      maxMemoryChars,
      maxIndexChars,
      memoryMd,
      indexMd,
      explicitBlock,
      forgottenBlock,
      transcript,
    },
    language,
  );

  const obj = await callOpenAiJsonChat({
    apiUrl,
    apiKey,
    model,
    temperature: 0.2,
    timeoutMs,
    errorPrefix: "Dreaming API",
    fetchImpl,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  });

  return validateDreamingOutput(obj, {
    prevMemoryMd: memoryMd,
    prevIndexMd: indexMd,
    maxMemoryChars,
    maxIndexChars,
    language,
  });
}

function hasExplicitChangesSinceCommit(explicitMemories, forgottenMemories, latestCommitMs) {
  const isNewer = (ts) => ts > 0 && (latestCommitMs === null || ts > latestCommitMs);
  const hasForgottenChange = forgottenMemories.some((m) =>
    isNewer(Math.max(Number(m.forgotten_at_ms) || 0, Number(m.updated_at_ms) || 0)),
  );
  if (hasForgottenChange) return true;
  return explicitMemories.some((m) =>
    isNewer(Math.max(Number(m.updated_at_ms) || 0, Number(m.created_at_ms) || 0)),
  );
}

export function prepareDreaming(
  cfg,
  { lookbackHours = cfg.dreaming.lookbackHours, now = new Date() } = {},
) {
  const store = createStoreApi(cfg);
  const sinceIso = new Date(now.getTime() - Math.max(1, lookbackHours) * MS_PER_HOUR).toISOString();
  const recent = store.recentMessages({ sinceIso, limit: DEFAULT_RECENT_MESSAGE_LIMIT });

  const formatted =
    recent.length > 0
      ? formatTranscriptForDreaming(recent, {
          maxInputChars: cfg.dreaming.maxInputChars,
          maxMsgChars: cfg.dreaming.maxMsgChars,
          maxAssistantChars: cfg.dreaming.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS,
        })
      : { transcript: "", includedSessionCount: 0, omittedSessionCount: 0, truncated: false };

  const current = readCurrentMemory(cfg);
  const baseHead = getHeadCommit(cfg.repoDir);
  const latestCommitMs = getLatestCommitTimestampMs(cfg.repoDir);
  const explicitMemories = store.listExplicit({ status: "active", limit: DEFAULT_EXPLICIT_MEMORY_LIMIT });
  const forgottenDays = Math.max(1, Number(cfg.explicitMemories?.recentForgottenDays) || DEFAULT_RECENT_FORGOTTEN_DAYS);
  const forgottenLimit = Math.max(1, Number(cfg.explicitMemories?.recentForgottenLimit) || DEFAULT_RECENT_FORGOTTEN_LIMIT);
  const forgottenMemories = store.recentForgotten({
    sinceMs: now.getTime() - forgottenDays * MS_PER_DAY,
    limit: forgottenLimit,
  });

  if (!formatted.transcript) {
    const hasExistingMemory = Boolean(current.memoryMd || current.indexMd);
    const needsQuietReconciliation =
      hasExistingMemory && hasExplicitChangesSinceCommit(explicitMemories, forgottenMemories, latestCommitMs);
    if (!needsQuietReconciliation) {
      return {
        skipped: true,
        reason:
          recent.length === 0
            ? "no recent messages in lookback window"
            : "no substantive user conversations in lookback window",
        messageCount: recent.length,
        includedSessionCount: 0,
        omittedSessionCount: 0,
        truncated: false,
      };
    }
  }

  return {
    skipped: false,
    messageCount: recent.length,
    includedSessionCount: formatted.includedSessionCount,
    omittedSessionCount: formatted.omittedSessionCount,
    truncated: formatted.truncated,
    baseHead,
    nowIso: now.toISOString(),
    memoryMd: current.memoryMd,
    indexMd: current.indexMd,
    explicitMemories,
    forgottenMemories,
    transcript: formatted.transcript,
  };
}

export async function synthesizeDreaming(
  cfg,
  prepared,
  { callApi = callDreamingLlm, fetchImpl = fetch } = {},
) {
  return await callApi(
    {
      memoryMd: prepared.memoryMd,
      indexMd: prepared.indexMd,
      explicitMemories: prepared.explicitMemories ?? [],
      forgottenMemories: prepared.forgottenMemories ?? [],
      transcript: prepared.transcript,
      nowIso: prepared.nowIso,
      maxMemoryChars: cfg.dreaming.maxMemoryChars,
      maxIndexChars: cfg.dreaming.maxIndexChars,
      language: cfg.language,
    },
    {
      apiUrl: cfg.dreaming.apiUrl || cfg.apiUrl,
      apiKey: cfg.dreaming.apiKey ?? cfg.apiKey,
      model: cfg.dreaming.model,
      timeoutMs: cfg.dreaming.timeoutMs,
      fetchImpl,
    },
  );
}

export function commitDreaming(cfg, prepared, result, { dryRun = false } = {}) {
  const prevMemoryMd = String(prepared?.memoryMd ?? "").trim();
  const prevIndexMd = String(prepared?.indexMd ?? "").trim();
  // Defensive re-validation for direct callers or custom `callApi` implementations
  // that bypass `callDreamingLlm`'s own `validateDreamingOutput` check.
  const validated = validateDreamingOutput(result, {
    prevMemoryMd,
    prevIndexMd,
    maxMemoryChars: cfg.dreaming?.maxMemoryChars ?? null,
    maxIndexChars: cfg.dreaming?.maxIndexChars ?? null,
    language: cfg.language ?? DEFAULT_LANGUAGE,
  });
  const unchangedNoOp =
    validated.memory_md === prevMemoryMd &&
    validated.index_md === prevIndexMd;
  const truncationMeta = {
    includedSessionCount: Number(prepared?.includedSessionCount) || 0,
    omittedSessionCount: Number(prepared?.omittedSessionCount) || 0,
    truncated: Boolean(prepared?.truncated),
    ...(validated.memoryTruncated ? { memoryTruncated: true } : {}),
    ...(validated.indexTruncated ? { indexTruncated: true } : {}),
  };

  if (dryRun) {
    return {
      dryRun: true,
      ...(unchangedNoOp ? { skipped: true, reason: "no-op: memory and index unchanged" } : {}),
      messageCount: prepared.messageCount,
      ...truncationMeta,
      summary: validated.summary,
      memoryChars: validated.memory_md.length,
      indexChars: validated.index_md.length,
      memory_md: validated.memory_md,
      index_md: validated.index_md,
    };
  }

  const currentHead = getHeadCommit(cfg.repoDir);
  if (currentHead !== prepared.baseHead) {
    return {
      skipped: true,
      conflict: true,
      reason: "memory repository HEAD changed during dreaming synthesis",
      baseHead: prepared.baseHead,
      currentHead,
      messageCount: prepared.messageCount,
      ...truncationMeta,
      summary: validated.summary,
    };
  }

  if (unchangedNoOp) {
    return {
      skipped: true,
      reason: "no-op: memory and index unchanged",
      messageCount: prepared.messageCount,
      ...truncationMeta,
      summary: validated.summary,
      memoryChars: validated.memory_md.length,
      indexChars: validated.index_md.length,
      git: { committed: false, head: currentHead },
    };
  }

  ensureMemoryRepo(cfg.repoDir);
  atomicWriteText(cfg.memoryMdPath, `${validated.memory_md}\n`);
  atomicWriteText(cfg.indexMdPath, `${validated.index_md}\n`);
  const git = commitMemoryRepo(cfg.repoDir, `memory(dream): ${validated.summary}`);

  return {
    skipped: false,
    messageCount: prepared.messageCount,
    ...truncationMeta,
    summary: validated.summary,
    memoryChars: validated.memory_md.length,
    indexChars: validated.index_md.length,
    git,
  };
}

export async function runDreaming(
  cfg,
  { lookbackHours = cfg.dreaming.lookbackHours, dryRun = false, now = new Date(), callApi = callDreamingLlm, fetchImpl = fetch } = {},
) {
  const prepared = prepareDreaming(cfg, { lookbackHours, now });
  if (prepared.skipped) {
    return prepared;
  }

  const result = await synthesizeDreaming(cfg, prepared, { callApi, fetchImpl });
  return commitDreaming(cfg, prepared, result, { dryRun });
}
