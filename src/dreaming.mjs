/**
 * L0 + L1 Offline Dreaming v3 Synthesizer.
 * Periodically consolidates recent cross-agent conversations into two human-readable,
 * Git-versioned Markdown files:
 *   - MEMORY.md (L0): Holistic evolving user profile, preferences, active projects/decisions,
 *                     and rolling 72h working state (contradictions reconciled, timelines updated).
 *   - INDEX.md  (L1): Compact topic/project directory with dates & session_id pointers to L2.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  buildDreamingUserPrompt,
  DEFAULT_LANGUAGE,
  formatMarkdownTruncationFooter,
  getDreamingSystemPrompt,
} from "./i18n.mjs";
import { callOpenAiJsonChat } from "./llm.mjs";
import { createStoreApi } from "./store.mjs";
import {
  atomicWriteText,
  isNoiseSession,
  isSyntheticUserMessage,
  safeChmodSync,
  sanitizeSingleLine,
  truncateText,
} from "./utils.mjs";

function runGitRaw(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runGit(repoDir, args) {
  return runGitRaw(repoDir, args).trim();
}

export function ensureMemoryRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  safeChmodSync(repoDir, 0o700);
  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(gitDir)) {
    runGit(repoDir, ["init", "-q"]);
    runGit(repoDir, ["config", "user.name", "agent-memory"]);
    runGit(repoDir, ["config", "user.email", "agent-memory@local"]);
  }
  safeChmodSync(gitDir, 0o700);
}

export function commitMemoryRepo(repoDir, message) {
  ensureMemoryRepo(repoDir);
  const status = runGit(repoDir, ["status", "--porcelain"]);
  if (!status) {
    return { committed: false, head: getHeadCommit(repoDir) };
  }
  runGit(repoDir, ["add", "MEMORY.md", "INDEX.md"]);
  runGit(repoDir, ["commit", "-q", "-m", sanitizeSingleLine(message || "memory(dream): update")]);
  return { committed: true, head: getHeadCommit(repoDir) };
}

export function getHeadCommit(repoDir) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return null;
  try {
    return runGit(repoDir, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
}

function getLatestCommitTimestampMs(repoDir) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return null;
  try {
    const out = runGit(repoDir, ["log", "-1", "--format=%ct"]);
    if (!out) return null;
    const sec = Number(out);
    return Number.isFinite(sec) ? sec * 1000 : null;
  } catch {
    return null;
  }
}

export function getHistory(repoDir, { limit = 15 } = {}) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return [];
  try {
    const out = runGit(repoDir, ["log", `-n`, String(limit), "--format=%H\t%h\t%aI\t%s"]);
    if (!out) return [];
    return out.split("\n").map((line) => {
      const [hash, shortHash, date, subject] = line.split("\t");
      return { hash, shortHash, date, subject };
    });
  } catch {
    return [];
  }
}

const ROLLBACK_MEMORY_FILES = ["MEMORY.md", "INDEX.md"];
const GIT_EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function validateGitRef(commitRef, label = "commit") {
  const ref = String(commitRef ?? "").trim();
  if (!ref || ref.startsWith("-")) {
    throw new Error(
      `Invalid ${label} reference${ref ? ` "${ref}"` : ""}. Run \`agent-memory history\` to list available commits.`,
    );
  }
  return ref;
}

function readCommitMeta(repoDir, hash) {
  let commit = { hash, shortHash: hash.slice(0, 7), date: null, subject: "" };
  try {
    const metaLine = runGit(repoDir, ["show", "-s", "--format=%H\t%h\t%aI\t%s", hash]);
    const [resolved, shortHash, date, subject] = metaLine.split("\t");
    if (resolved) {
      commit = { hash: resolved, shortHash: shortHash || resolved.slice(0, 7), date: date || null, subject: subject || "" };
    }
  } catch {
    // Keep fallback commit metadata derived from hash
  }
  return commit;
}

function resolveCommitHash(repoDir, commitRef, label = "commit") {
  const ref = validateGitRef(commitRef, label);
  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(gitDir)) {
    throw new Error(
      `No memory history found (missing ${gitDir}). Run \`agent-memory history\` to list available commits.`,
    );
  }
  try {
    const hash = runGit(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
    return { ref, hash, commit: readCommitMeta(repoDir, hash) };
  } catch {
    throw new Error(
      `Invalid ${label} reference "${ref}": commit not found in memory repository. Run \`agent-memory history\` to list available commits.`,
    );
  }
}

function resolveParentCommitHash(repoDir, hash) {
  try {
    return runGit(repoDir, ["rev-parse", "--verify", `${hash}^`]);
  } catch {
    return null;
  }
}

function normalizeDiffFiles(file) {
  if (file === undefined || file === null || String(file).trim() === "") {
    return [...ROLLBACK_MEMORY_FILES];
  }
  const raw = String(file).trim();
  const lower = raw.toLowerCase();
  if (lower === "memory" || lower === "memory.md") return ["MEMORY.md"];
  if (lower === "index" || lower === "index.md") return ["INDEX.md"];
  throw new Error(
    `Invalid diff file "${raw}". Supported files: ${ROLLBACK_MEMORY_FILES.join(", ")}.`,
  );
}

function countUnifiedDiffLines(diffText) {
  let addedLines = 0;
  let removedLines = 0;
  for (const line of String(diffText || "").split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) addedLines += 1;
    else if (line.startsWith("-")) removedLines += 1;
  }
  return { addedLines, removedLines };
}

export function diffMemoryCommits(repoDir, { ref = null, against = null, file = null } = {}) {
  const targetFiles = normalizeDiffFiles(file);
  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(gitDir)) {
    throw new Error(
      `No memory history found (missing ${gitDir}). Run \`agent-memory dream\` first or run \`agent-memory history\`.`,
    );
  }

  const headHash = getHeadCommit(repoDir);
  if (!headHash) {
    throw new Error(
      "No commits found in memory repository. Run `agent-memory dream` first.",
    );
  }

  const hasRef = ref !== null && ref !== undefined && String(ref).trim() !== "";
  const hasAgainst = against !== null && against !== undefined && String(against).trim() !== "";

  let mode = "commit";
  let fromHash = null;
  let toHash = null;
  let fromRef = null;
  let toRef = null;
  let commit = null;

  if (hasRef && hasAgainst) {
    const resolvedTo = resolveCommitHash(repoDir, ref, "diff commit");
    const resolvedFrom = resolveCommitHash(repoDir, against, "diff base");
    mode = "range";
    fromHash = resolvedFrom.hash;
    toHash = resolvedTo.hash;
    fromRef = resolvedFrom.hash;
    toRef = resolvedTo.hash;
    commit = resolvedTo.commit;
  } else if (hasRef) {
    const resolvedTo = resolveCommitHash(repoDir, ref, "diff commit");
    const parentHash = resolveParentCommitHash(repoDir, resolvedTo.hash);
    mode = "commit";
    fromHash = parentHash || GIT_EMPTY_TREE_HASH;
    toHash = resolvedTo.hash;
    fromRef = parentHash;
    toRef = resolvedTo.hash;
    commit = resolvedTo.commit;
  } else if (hasAgainst) {
    const resolvedFrom = resolveCommitHash(repoDir, against, "diff base");
    mode = "range";
    fromHash = resolvedFrom.hash;
    toHash = headHash;
    fromRef = resolvedFrom.hash;
    toRef = headHash;
    commit = readCommitMeta(repoDir, headHash);
  } else {
    const dirtyStatus = runGit(repoDir, ["status", "--porcelain", "--", ...targetFiles]);
    if (dirtyStatus) {
      mode = "working-tree";
      fromHash = headHash;
      toHash = null;
      fromRef = headHash;
      toRef = "WORKTREE";
      commit = readCommitMeta(repoDir, headHash);
    } else {
      const parentHash = resolveParentCommitHash(repoDir, headHash);
      mode = "commit";
      fromHash = parentHash || GIT_EMPTY_TREE_HASH;
      toHash = headHash;
      fromRef = parentHash;
      toRef = headHash;
      commit = readCommitMeta(repoDir, headHash);
    }
  }

  const files = {};
  const diffParts = [];
  for (const name of targetFiles) {
    const gitArgs =
      mode === "working-tree"
        ? ["diff", "--no-color", fromHash, "--", name]
        : ["diff", "--no-color", fromHash, toHash, "--", name];
    const diffText = runGitRaw(repoDir, gitArgs).trimEnd();
    const { addedLines, removedLines } = countUnifiedDiffLines(diffText);
    files[name] = {
      changed: diffText.length > 0,
      addedLines,
      removedLines,
      diff: diffText,
    };
    if (diffText) {
      diffParts.push(diffText);
    }
  }

  const combinedDiff = diffParts.join("\n");
  return {
    mode,
    fromRef,
    toRef,
    commit,
    changed: Object.values(files).some((f) => f.changed),
    files,
    diff: combinedDiff,
  };
}

function resolveRollbackCommit(repoDir, commitRef) {
  const ref = String(commitRef ?? "").trim();
  if (!ref || ref.startsWith("-")) {
    throw new Error(
      `Invalid rollback commit reference${ref ? ` "${ref}"` : ""}. Run \`agent-memory history\` to list available commits.`,
    );
  }

  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(gitDir)) {
    throw new Error(
      `No memory history found (missing ${gitDir}); cannot rollback to "${ref}". Run \`agent-memory history\` to list available commits.`,
    );
  }

  let resolvedHash;
  try {
    resolvedHash = runGit(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    throw new Error(
      `Invalid rollback commit reference "${ref}": commit not found in memory repository. Run \`agent-memory history\` to list available commits.`,
    );
  }

  let files = [];
  try {
    const listed = runGit(repoDir, ["ls-tree", "--name-only", resolvedHash, "--", ...ROLLBACK_MEMORY_FILES]);
    files = listed
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => ROLLBACK_MEMORY_FILES.includes(s));
  } catch {
    throw new Error(
      `Unable to inspect commit "${ref}" in memory repository. Run \`agent-memory history\` to list available commits.`,
    );
  }

  if (files.length === 0) {
    throw new Error(
      `Invalid rollback commit reference "${ref}": commit does not contain MEMORY.md or INDEX.md. Run \`agent-memory history\` to list available commits.`,
    );
  }

  const commit = readCommitMeta(repoDir, resolvedHash);

  return { ref, commit, files };
}

function summarizeTextDiff(currentText, targetText) {
  const cur = String(currentText ?? "");
  const tgt = String(targetText ?? "");
  const changed = cur !== tgt;
  const curTrim = cur.trim();
  const tgtTrim = tgt.trim();

  if (!changed) {
    return {
      changed: false,
      currentChars: curTrim.length,
      targetChars: tgtTrim.length,
      charDelta: 0,
      addedLines: 0,
      removedLines: 0,
    };
  }

  const curLines = curTrim ? curTrim.split(/\r?\n/) : [];
  const tgtLines = tgtTrim ? tgtTrim.split(/\r?\n/) : [];
  const curCounts = new Map();
  for (const line of curLines) {
    curCounts.set(line, (curCounts.get(line) || 0) + 1);
  }
  let addedLines = 0;
  for (const line of tgtLines) {
    const remaining = curCounts.get(line) || 0;
    if (remaining > 0) {
      curCounts.set(line, remaining - 1);
    } else {
      addedLines += 1;
    }
  }
  let removedLines = 0;
  for (const remaining of curCounts.values()) {
    removedLines += remaining;
  }

  return {
    changed: true,
    currentChars: curTrim.length,
    targetChars: tgtTrim.length,
    charDelta: tgtTrim.length - curTrim.length,
    addedLines,
    removedLines,
  };
}

export function previewRollbackMemory(repoDir, commitRef) {
  const resolved = resolveRollbackCommit(repoDir, commitRef);
  const fileSummaries = {};
  const restoredRaw = {};
  const diffParts = [];

  for (const name of ROLLBACK_MEMORY_FILES) {
    const diskPath = path.join(repoDir, name);
    const currentRaw = fs.existsSync(diskPath) ? fs.readFileSync(diskPath, "utf8") : "";
    const presentInCommit = resolved.files.includes(name);
    let targetRaw = currentRaw;
    if (presentInCommit) {
      try {
        targetRaw = runGitRaw(repoDir, ["show", `${resolved.commit.hash}:${name}`]);
      } catch {
        throw new Error(
          `Failed to read ${name} from commit "${resolved.ref}". Run \`agent-memory history\` to choose a valid memory commit.`,
        );
      }
    }
    restoredRaw[name] = targetRaw;
    const summary = summarizeTextDiff(currentRaw, targetRaw);
    let unifiedDiff = "";
    if (presentInCommit && summary.changed) {
      try {
        unifiedDiff = runGitRaw(repoDir, ["diff", "--no-color", "-R", resolved.commit.hash, "--", name]).trimEnd();
      } catch {
        unifiedDiff = "";
      }
    }
    if (unifiedDiff) {
      diffParts.push(unifiedDiff);
    }
    fileSummaries[name] = {
      presentInCommit,
      ...summary,
      diff: unifiedDiff,
    };
  }

  return {
    dryRun: true,
    ref: resolved.ref,
    commit: resolved.commit,
    files: resolved.files,
    memory: {
      changed: Object.values(fileSummaries).some((f) => f.changed),
      files: fileSummaries,
      diff: diffParts.join("\n"),
    },
    restoredContent: {
      memoryMd: restoredRaw["MEMORY.md"].trim(),
      indexMd: restoredRaw["INDEX.md"].trim(),
    },
  };
}

export function rollbackMemory(repoDir, commitRef) {
  const resolved = resolveRollbackCommit(repoDir, commitRef);
  ensureMemoryRepo(repoDir);

  try {
    runGit(repoDir, ["checkout", resolved.commit.hash, "--", ...resolved.files]);
  } catch {
    throw new Error(
      `Failed to restore ${resolved.files.join(" and ")} from commit "${resolved.ref}". Run \`agent-memory history\` to choose a valid memory commit.`,
    );
  }

  for (const name of resolved.files) {
    safeChmodSync(path.join(repoDir, name), 0o600);
  }

  try {
    return commitMemoryRepo(repoDir, `memory(rollback): restore to ${resolved.ref}`);
  } catch {
    throw new Error(
      `Failed to commit rollback to "${resolved.ref}". Run \`agent-memory history\` to inspect memory repository state.`,
    );
  }
}

export function readCurrentMemory(cfg) {
  const memoryMd = fs.existsSync(cfg.memoryMdPath) ? fs.readFileSync(cfg.memoryMdPath, "utf8").trim() : "";
  const indexMd = fs.existsSync(cfg.indexMdPath) ? fs.readFileSync(cfg.indexMdPath, "utf8").trim() : "";
  return { memoryMd, indexMd };
}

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
  { maxInputChars = 32_000, maxMsgChars = 1200, maxAssistantChars = 450 } = {},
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
    ? new Date(nowMs - 7 * 86_400_000).toISOString().slice(0, 10)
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
  const sinceIso = new Date(now.getTime() - Math.max(1, lookbackHours) * 3_600_000).toISOString();
  const recent = store.recentMessages({ sinceIso, limit: 400 });

  const formatted =
    recent.length > 0
      ? formatTranscriptForDreaming(recent, {
          maxInputChars: cfg.dreaming.maxInputChars,
          maxMsgChars: cfg.dreaming.maxMsgChars,
          maxAssistantChars: cfg.dreaming.maxAssistantChars ?? 450,
        })
      : { transcript: "", includedSessionCount: 0, omittedSessionCount: 0, truncated: false };

  const current = readCurrentMemory(cfg);
  const baseHead = getHeadCommit(cfg.repoDir);
  const latestCommitMs = getLatestCommitTimestampMs(cfg.repoDir);
  const explicitMemories = store.listExplicit({ status: "active", limit: 200 });
  const forgottenDays = Math.max(1, Number(cfg.explicitMemories?.recentForgottenDays) || 30);
  const forgottenLimit = Math.max(1, Number(cfg.explicitMemories?.recentForgottenLimit) || 25);
  const forgottenMemories = store.recentForgotten({
    sinceMs: now.getTime() - forgottenDays * 86_400_000,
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
