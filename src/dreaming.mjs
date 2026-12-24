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

const DREAMING_SYSTEM_PROMPT = `你是个人跨 Agent 长期记忆的离线「Dreaming」合成器（融合 ChatGPT Dreaming v3 与三层记忆架构）。
所有原始对话和工具调用都已无损保存在 L2 SQLite 数据库中，同时最近约 40 个会话的纯用户消息（Recent Conversations）会由系统单独直通给模型。
你的任务不是记流水账，而是在后台像睡眠巩固一样，将「现有记忆」与「近期跨 Agent 新增对话」整体重合成两份极简、无矛盾、有时间意识的 Markdown：

1. \`memory_md\`（L0 常驻画像，总字数严格不超过要求上限）：
   包含 4 个精简二级标题：
   - \`## 画像与技术栈\`：长期稳定的身份、环境、主力工具与核心仓库
   - \`## 稳定偏好\`：沟通风格、工程原则、常用习惯（新偏好直接替代旧偏好）
   - \`## 当前活跃项目与决策\`：仍在推进的项目、架构方案与有效约束（已完结或被推翻的直接删改，绝不堆叠矛盾）
   - \`## 近 72 小时动态\`：当前主线、关键变更与卡点（过时事项自动转为已完成或移除；注意核对当前日期更新时态）

2. \`index_md\`（L1 原始记忆目录，总字数严格不超过要求上限）：
   充当 L2 原始日志的「跨周期目录」（重点沉淀可能滑出近期 40 会话窗口、仍值得回溯的重要主题与踩坑），每条一行：
   \`- [YYYY-MM-DD | source | session_id] 主题与关键结论/可查细节（如某命令、某报错、某设计取舍）\`
   让 Agent 一眼知道「历史上有过什么、去哪条 session 查原文」。

规则：
- 严格忠实于现有记忆与对话事实，严禁编造或替截断片段补全数字/细节。
- 主动消解矛盾、合并重复、修正过时时态（例如过去计划的日期已过则改为已完成或移除）。
- 若提供了「置顶显式记忆（最高优先级约束）」，必须将其视为用户明确指定的权威规则：保留并遵循其中的偏好与约束，不得用历史对话覆盖或推翻它们。
- 若提供了「近期已遗忘条目（禁止重新引入）」，这些是用户明确要求遗忘或撤销的事实：请从 MEMORY.md 与 INDEX.md 中清理对应过时陈述，严禁依据旧对话重新引入。
- 如果新增对话完全没有值得更新的信息，保持现有内容不变即可。
- 必须输出严格合法的 JSON（不要输出 JSON 以外的文字）：
{
  "memory_md": "...",
  "index_md": "...",
  "summary": "一句中文概括本次做梦更新了什么（无变化则写 no-op）"
}`;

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

  let commit = { hash: resolvedHash, shortHash: resolvedHash.slice(0, 7), date: null, subject: "" };
  try {
    const metaLine = runGit(repoDir, ["show", "-s", "--format=%H\t%h\t%aI\t%s", resolvedHash]);
    const [hash, shortHash, date, subject] = metaLine.split("\t");
    if (hash) {
      commit = { hash, shortHash: shortHash || hash.slice(0, 7), date: date || null, subject: subject || "" };
    }
  } catch {
    // Keep fallback commit metadata derived from resolvedHash
  }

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
    fileSummaries[name] = {
      presentInCommit,
      ...summarizeTextDiff(currentRaw, targetRaw),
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

function formatTranscriptForDreaming(
  messages,
  { maxInputChars = 32_000, maxMsgChars = 1200, maxAssistantChars = 450 } = {},
) {
  const bySession = new Map();
  for (const m of messages) {
    let arr = bySession.get(m.session_id);
    if (!arr) {
      arr = [];
      bySession.set(m.session_id, arr);
    }
    arr.push(m);
  }

  const sections = [];
  let total = 0;
  for (const [sid, list] of bySession.entries()) {
    const first = list[0];
    const firstUser = list.find((m) => m.role === "user" && !isSyntheticUserMessage(m.content));
    if (!firstUser) continue;
    if (isNoiseSession({ title: first.session_title, firstUserMessage: firstUser.content })) {
      continue;
    }

    const header = `### [${first.source} | ${sid}] ${first.session_title || "(untitled)"}`;
    const lines = [header];
    for (const m of list) {
      if (m.role === "user" && isSyntheticUserMessage(m.content)) continue;
      const date = String(m.created_at || "").slice(0, 16).replace("T", " ");
      const body =
        m.role === "user"
          ? truncateText(m.content, maxMsgChars)
          : compactAssistantContent(m.content, Math.min(maxMsgChars, maxAssistantChars));
      if (!body) continue;
      lines.push(`[${date}] ${m.role}: ${body}`);
    }
    if (lines.length <= 1) continue;
    const block = lines.join("\n");
    if (total + block.length > maxInputChars && sections.length > 0) break;
    sections.push(block);
    total += block.length + 2;
  }
  return sections.join("\n\n");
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

function isNoOpSummary(summary) {
  return /^no-?op$/i.test(String(summary ?? "").trim());
}

function validateDreamingOutput(result, { prevMemoryMd = "", prevIndexMd = "" } = {}) {
  if (typeof result?.memory_md !== "string" || typeof result?.index_md !== "string") {
    throw new Error("Dreaming response must contain string fields memory_md and index_md");
  }
  const memory_md = result.memory_md.trim();
  const index_md = result.index_md.trim();
  const existingMemory = String(prevMemoryMd ?? "").trim();
  const existingIndex = String(prevIndexMd ?? "").trim();

  if (existingMemory && !memory_md) {
    throw new Error(
      "Refusing to overwrite non-empty MEMORY.md with empty dreaming output. Check your dreaming model/prompt or run `agent-memory dream --dry-run`.",
    );
  }
  if (existingIndex && !index_md) {
    throw new Error(
      "Refusing to overwrite non-empty INDEX.md with empty dreaming output. Check your dreaming model/prompt or run `agent-memory dream --dry-run`.",
    );
  }

  return {
    memory_md,
    index_md,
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
  },
  { apiUrl, apiKey, model, timeoutMs = 120_000, fetchImpl = fetch },
) {
  const explicitBlock = formatExplicitConstraints(explicitMemories);
  const forgottenBlock = formatExplicitConstraints(forgottenMemories, { includeForgottenAt: true });

  const sections = [
    `当前时间（UTC）：${nowIso}`,
    `预算上限：memory_md ≤ ${maxMemoryChars} 字符；index_md ≤ ${maxIndexChars} 字符。`,
    "",
    "=== 现有 MEMORY.md ===",
    memoryMd || "(空)",
    "",
    "=== 现有 INDEX.md ===",
    indexMd || "(空)",
  ];
  if (explicitBlock) {
    sections.push("", "=== 置顶显式记忆（最高优先级约束）===", explicitBlock);
  }
  if (forgottenBlock) {
    sections.push("", "=== 近期已遗忘条目（禁止重新引入）===", forgottenBlock);
  }
  sections.push("", "=== 近期跨 Agent 对话记录 ===", transcript);

  const userPrompt = sections.join("\n");

  const obj = await callOpenAiJsonChat({
    apiUrl,
    apiKey,
    model,
    temperature: 0.2,
    timeoutMs,
    errorPrefix: "Dreaming API",
    fetchImpl,
    messages: [
      { role: "system", content: DREAMING_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
  });

  return validateDreamingOutput(obj, { prevMemoryMd: memoryMd, prevIndexMd: indexMd });
}

export function prepareDreaming(
  cfg,
  { lookbackHours = cfg.dreaming.lookbackHours, now = new Date() } = {},
) {
  const store = createStoreApi(cfg);
  const sinceIso = new Date(now.getTime() - Math.max(1, lookbackHours) * 3_600_000).toISOString();
  const recent = store.recentMessages({ sinceIso, limit: 400 });

  if (recent.length === 0) {
    return { skipped: true, reason: "no recent messages in lookback window", messageCount: 0 };
  }

  const transcript = formatTranscriptForDreaming(recent, {
    maxInputChars: cfg.dreaming.maxInputChars,
    maxMsgChars: cfg.dreaming.maxMsgChars,
    maxAssistantChars: cfg.dreaming.maxAssistantChars ?? 450,
  });
  if (!transcript) {
    return { skipped: true, reason: "no substantive user conversations in lookback window", messageCount: recent.length };
  }

  const current = readCurrentMemory(cfg);
  const baseHead = getHeadCommit(cfg.repoDir);
  const explicitMemories = store.listExplicit({ status: "active", limit: 200 });
  const forgottenDays = Math.max(1, Number(cfg.explicitMemories?.recentForgottenDays) || 30);
  const forgottenLimit = Math.max(1, Number(cfg.explicitMemories?.recentForgottenLimit) || 25);
  const forgottenMemories = store.recentForgotten({
    sinceMs: now.getTime() - forgottenDays * 86_400_000,
    limit: forgottenLimit,
  });

  return {
    skipped: false,
    messageCount: recent.length,
    baseHead,
    nowIso: now.toISOString(),
    memoryMd: current.memoryMd,
    indexMd: current.indexMd,
    explicitMemories,
    forgottenMemories,
    transcript,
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
    },
    {
      apiUrl: cfg.apiUrl,
      apiKey: cfg.apiKey,
      model: cfg.dreaming.model,
      timeoutMs: cfg.dreaming.timeoutMs,
      fetchImpl,
    },
  );
}

export function commitDreaming(cfg, prepared, result, { dryRun = false } = {}) {
  const prevMemoryMd = String(prepared?.memoryMd ?? "").trim();
  const prevIndexMd = String(prepared?.indexMd ?? "").trim();
  const validated = validateDreamingOutput(result, { prevMemoryMd, prevIndexMd });
  const unchangedNoOp =
    isNoOpSummary(validated.summary) &&
    validated.memory_md === prevMemoryMd &&
    validated.index_md === prevIndexMd;

  if (dryRun) {
    return {
      dryRun: true,
      ...(unchangedNoOp ? { skipped: true, reason: "no-op: memory and index unchanged" } : {}),
      messageCount: prepared.messageCount,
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
      summary: validated.summary,
    };
  }

  if (unchangedNoOp) {
    return {
      skipped: true,
      reason: "no-op: memory and index unchanged",
      messageCount: prepared.messageCount,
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
