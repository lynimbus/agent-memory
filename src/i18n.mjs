/**
 * Localization templates and locale normalization for agent-memory.
 * Supports built-in "zh" (default) and "en" templates, normalizes regional
 * locale tags (e.g. zh-CN, zh_TW, en-US, en_GB), and maps any other non-empty
 * language tag (e.g. ja, fr, de, es) to the English template with an explicit
 * output-language directive for LLMs.
 */

import { sanitizeSingleLine } from "./utils.mjs";

export const DEFAULT_LANGUAGE = "zh";

/**
 * Normalize a raw language/locale tag.
 * - Empty, whitespace-only, or non-string values fall back to `fallback` (default "zh").
 * - `zh`, `zh-CN`, `zh_TW`, `zh-*` (case-insensitive) -> "zh"
 * - `en`, `en-US`, `en_GB`, `en-*` (case-insensitive) -> "en"
 * - Any other non-empty language tag -> normalized BCP-47 style tag (e.g. "ja", "fr", "pt-BR").
 */
export function normalizeLanguage(raw, fallback = DEFAULT_LANGUAGE) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  const hyphenated = trimmed.replace(/_/g, "-");
  const lower = hyphenated.toLowerCase();
  if (lower === "zh" || lower.startsWith("zh-")) return "zh";
  if (lower === "en" || lower.startsWith("en-")) return "en";

  const parts = hyphenated.split("-").filter(Boolean);
  if (parts.length === 0) return fallback;
  const [primary, ...rest] = parts;
  return [primary.toLowerCase(), ...rest].join("-");
}

/**
 * Resolve a language setting into its normalized tag, built-in template key
 * ("zh" | "en"), and optional LLM output-language directive for custom tags.
 */
export function resolveLocale(language, fallback = DEFAULT_LANGUAGE) {
  const normalized = normalizeLanguage(language, fallback);
  if (normalized === "zh") {
    return {
      language: "zh",
      templateKey: "zh",
      outputLanguageDirective: null,
    };
  }
  if (normalized === "en") {
    return {
      language: "en",
      templateKey: "en",
      outputLanguageDirective: null,
    };
  }
  return {
    language: normalized,
    templateKey: "en",
    outputLanguageDirective: `Output language requirement: Write all natural-language output in ${normalized}.`,
  };
}

const DREAMING_SYSTEM_PROMPTS = Object.freeze({
  zh: `你是个人跨 Agent 长期记忆的离线「Dreaming」合成器（融合 ChatGPT Dreaming v3 与三层记忆架构）。
所有原始对话和工具调用都已无损保存在 L2 SQLite 数据库中，同时最近约 40 个会话的纯用户消息（Recent Conversations）会由系统单独直通给模型。
你的任务不是记流水账，而是在后台像睡眠巩固一样，将「现有记忆」与「近期跨 Agent 新增对话」整体重合成两份极简、无矛盾、有时间意识的 Markdown：

1. \`memory_md\`（L0 常驻画像，总字数严格不超过要求上限，显式拆分为静态层与易变状态层）：
   **静态层（低频变更，仅事实变化时修改）：**
   - \`## 画像与技术栈\`：长期稳定的身份、环境、主力工具与核心仓库（跳过已在「置顶显式记忆」写明的细节）
   - \`## 稳定偏好\`：沟通风格、工程原则、常用习惯（新偏好直接替代旧偏好；禁止复述置顶显式记忆中的条文）
   **易变状态层（高频 KV 覆盖式区块，防老化）：**
   - \`## 当前活跃项目状态\`：采用 KV 覆盖式格式 \`- <项目/主题> = <当前状态> | updated: YYYY-MM-DD | next: <下一步/卡点>\`；同一 key 只保留最新一行并直接覆写旧值，绝不追加历史流水或堆叠矛盾
   - \`## 近 72 小时动态\`：当前主线、关键变更锚点与卡点（过时事项自动转为已完成或移除；注意核对当前日期更新时态）

2. \`index_md\`（L1 原始记忆目录，总字数严格不超过要求上限）：
   充当 L2 原始日志的「跨周期主题目录」（重点沉淀跨周期、可能滑出近 72 小时或近期会话窗口、仍值得回溯的重要主题与踩坑，避免与 \`## 近 72 小时动态\` 简单重复），每条一行：
   \`- [YYYY-MM-DD | source | session_id] 主题与关键结论/可查细节（如某命令、某报错、某设计取舍）\`
   让 Agent 一眼知道「历史上有过什么、去哪条 session 查原文」。

规则：
- 严格忠实于现有记忆与对话事实，严禁编造或替截断片段补全数字/细节。
- **7 天老化下沉**：对比「当前时间（UTC）」及提供的老化截止日期，凡在 \`## 当前活跃项目状态\` 或 \`## 近 72 小时动态\` 中超过 **7 天**无新进展的短期未决项、临时阻塞或阶段性状态，必须主动从 L0 移除并下沉到 L1 \`index_md\`（保留 \`[YYYY-MM-DD | source | session_id]\` 指针），不再滞留在 L0 误导新会话。
- 主动消解矛盾、合并重复、修正过时时态（例如过去计划的日期已过则改为已完成或移除）。
- 若提供了「置顶显式记忆（最高优先级约束）」，它们会被系统单独高优先级常驻注入：请遵循其中的约束，**但严禁在 \`memory_md\` 中复述置顶记忆已写明的规则、硬件参数或环境细节**，避免双倍占位；L0 只写补充的活跃项目状态与近 72h 锚点。
- 若提供了「近期已遗忘条目（禁止重新引入）」，这些是用户明确要求遗忘或撤销的事实：请从 MEMORY.md 与 INDEX.md 中清理对应过时陈述，严禁依据旧对话重新引入。
- 如果新增对话完全没有值得更新的信息，保持现有内容不变即可。
- 必须输出严格合法的 JSON（不要输出 JSON 以外的文字）：
{
  "memory_md": "...",
  "index_md": "...",
  "summary": "一句中文概括本次做梦更新了什么（无变化则写 no-op）"
}`,

  en: `You are an offline "Dreaming" synthesizer for personal cross-agent long-term memory (combining ChatGPT Dreaming v3 with a three-tier memory architecture).
All raw conversations and tool calls are stored losslessly in the L2 SQLite database, and user-only messages from roughly the last 40 sessions (Recent Conversations) are passed directly to the model separately.
Your job is not to keep a chronological log, but to consolidate the "existing memory" and "recent cross-agent conversations" into two concise, contradiction-free, time-aware Markdown documents:

1. \`memory_md\` (L0 persistent profile, strictly within the requested character budget, explicitly split into static and volatile layers):
   **Static layer (low-churn, update only when facts change):**
   - \`## Profile & Tech Stack\`: stable identity, environment, primary tools, and core repositories (omit details already stated in Pinned Explicit Memories)
   - \`## Stable Preferences\`: communication style, engineering principles, recurring habits (replace old preferences with newer ones; do NOT restate pinned explicit rules)
   **Volatile state layer (high-churn KV-overwrite section, anti-staleness):**
   - \`## Active Project State\`: KV-overwrite format \`- <project/topic> = <current state> | updated: YYYY-MM-DD | next: <next step/blocker>\`; keep exactly one latest line per key by overwriting the old value — never append history logs or accumulate contradictions
   - \`## Recent 72h Activity\`: current focus, key change anchors, and blockers (mark past items done or remove stale ones; check the current date to keep tenses accurate)

2. \`index_md\` (L1 topic directory, strictly within the requested character budget):
   Serves as a cross-cycle index into L2 raw logs (highlighting important cross-cycle topics and pitfalls worth revisiting after they age out of the 72h/recent window; avoid repeating \`## Recent 72h Activity\` verbatim), one entry per line:
   \`- [YYYY-MM-DD | source | session_id] Topic and key conclusion/lookup detail (e.g., exact command, error, or design trade-off)\`
   So an agent can immediately see what happened historically and which session to inspect for full transcripts.

Rules:
- Stay strictly faithful to existing memory and conversation facts; never fabricate or extrapolate numbers/details past truncated snippets.
- **7-day staleness demotion**: Compare against "Current time (UTC)" and the provided stale cutoff date; any short-term open item, temporary blocker, or transient state in \`## Active Project State\` or \`## Recent 72h Activity\` with **no new progress for over 7 days** MUST be removed from L0 and demoted into L1 \`index_md\` (keeping its \`[YYYY-MM-DD | source | session_id]\` pointer) so stale state does not mislead new sessions.
- Actively resolve contradictions, merge duplicates, and update outdated tenses (e.g. if a planned date has passed, mark it completed or remove it).
- If "Pinned Explicit Memories (Highest-Priority Constraints)" are provided, they are already injected separately at higher priority: follow their constraints, **and do NOT repeat or paraphrase those rules, hardware specs, or environment details inside \`memory_md\`**. Keep L0 focused on active project state and recent 72h anchors.
- If "Recently Forgotten Entries (Do Not Reintroduce)" are provided, these are facts the user explicitly asked to forget or revoke: remove corresponding outdated statements from MEMORY.md and INDEX.md, and never reintroduce them from old conversations.
- If the new conversations contain nothing worth updating, keep the existing content unchanged.
- Output strictly valid JSON only (no text outside the JSON object):
{
  "memory_md": "...",
  "index_md": "...",
  "summary": "One concise sentence summarizing what changed in this dreaming pass (or 'no-op' if unchanged)"
}`,
});

export function getDreamingSystemPrompt(language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  const base = DREAMING_SYSTEM_PROMPTS[locale.templateKey];
  if (!locale.outputLanguageDirective) return base;
  return `${base}\n\n${locale.outputLanguageDirective} Write all section headings, memory entries, index descriptions, and the "summary" field in ${locale.language}.`;
}

export function buildDreamingUserPrompt(
  {
    nowIso,
    staleCutoffDate = null,
    maxMemoryChars,
    maxIndexChars,
    memoryMd,
    indexMd,
    explicitBlock = "",
    forgottenBlock = "",
    transcript,
  },
  language = DEFAULT_LANGUAGE,
) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  const hasTranscript = Boolean(String(transcript ?? "").trim());
  if (locale.templateKey === "zh") {
    const sections = [
      `当前时间（UTC）：${nowIso}`,
      staleCutoffDate
        ? `易变状态老化截止日期：早于 ${staleCutoffDate} 且无新进展的短期未决项请下沉到 INDEX.md。`
        : "",
      `预算上限：memory_md ≤ ${maxMemoryChars} 字符；index_md ≤ ${maxIndexChars} 字符。`,
      "",
      "=== 现有 MEMORY.md ===",
      memoryMd || "(空)",
      "",
      "=== 现有 INDEX.md ===",
      indexMd || "(空)",
    ].filter((line, idx) => line !== "" || idx >= 3);
    if (explicitBlock) {
      sections.push("", "=== 置顶显式记忆（最高优先级约束）===", explicitBlock);
    }
    if (forgottenBlock) {
      sections.push("", "=== 近期已遗忘条目（禁止重新引入）===", forgottenBlock);
    }
    sections.push(
      "",
      "=== 近期跨 Agent 对话记录 ===",
      hasTranscript
        ? transcript
        : "(无近期新增对话；请仅根据置顶显式记忆与近期已遗忘条目核对并清理现有 MEMORY.md 和 INDEX.md)",
    );
    return sections.join("\n");
  }

  const sections = [
    `Current time (UTC): ${nowIso}`,
    staleCutoffDate
      ? `Volatile state stale cutoff: demote short-term open items with no progress since before ${staleCutoffDate} to INDEX.md.`
      : "",
    `Character budget: memory_md <= ${maxMemoryChars} chars; index_md <= ${maxIndexChars} chars.`,
    "",
    "=== Current MEMORY.md ===",
    memoryMd || "(empty)",
    "",
    "=== Current INDEX.md ===",
    indexMd || "(empty)",
  ].filter((line, idx) => line !== "" || idx >= 3);
  if (explicitBlock) {
    sections.push("", "=== Pinned Explicit Memories (Highest-Priority Constraints) ===", explicitBlock);
  }
  if (forgottenBlock) {
    sections.push("", "=== Recently Forgotten Entries (Do Not Reintroduce) ===", forgottenBlock);
  }
  sections.push(
    "",
    "=== Recent Cross-Agent Conversations ===",
    hasTranscript
      ? transcript
      : "(no recent conversations; reconcile and clean up existing MEMORY.md and INDEX.md based on pinned explicit memories and recently forgotten entries)",
  );
  return sections.join("\n");
}

export function getDecisionScoreSystemPrompt(maxSelected, language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  if (locale.templateKey === "zh") {
    return `你是一个实时记忆推荐器（Side-model Recommender / Decision Scorer）。
给定用户当前提问与候选清单（每条带整数 idx），只评估相关性并输出 0~${maxSelected} 条最相关候选的 idx 与 0~1 分数。
铁律：
- 宁缺毋滥：若候选都无关或只是噪声，返回 {"scores": []}。
- 不要编造清单之外的 idx，不要输出 summary 或 reason 字段。

严格返回 JSON（无多余文字）：
{"scores":[{"idx":0,"score":0.92}]}`;
  }

  const base = `You are a real-time memory recommender (Side-model Recommender / Decision Scorer).
Given the user's current prompt and a list of candidates (each with an integer idx), score relevance only and return 0..${maxSelected} most relevant items as idx and score (0..1).
Rules:
- Prefer precision over recall: if all candidates are irrelevant or noise, return {"scores": []}.
- Never fabricate an idx outside the list. Do NOT output summary or reason fields.

Return strict JSON only (no extra text):
{"scores":[{"idx":0,"score":0.92}]}`;

  if (!locale.outputLanguageDirective) return base;
  return `${base}\n\n${locale.outputLanguageDirective}`;
}

export function buildDecisionScoreUserPrompt(
  { prompt, cwd, project, indexSnippet, candidates, maxSelected },
  language = DEFAULT_LANGUAGE,
) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  const compact = (candidates || []).map((c) => ({
    idx: c.idx,
    ...(c.source ? { source: c.source } : {}),
    ...(c.date ? { date: c.date } : {}),
    ...(c.title ? { title: c.title } : {}),
    ...(c.project ? { project: c.project } : {}),
    text: c.text ?? c.snippet ?? "",
  }));
  const lines =
    locale.templateKey === "zh"
      ? [
          `当前提问：${sanitizeSingleLine(prompt)}`,
          cwd ? `当前目录：${cwd}` : "",
          project ? `项目过滤：${project}` : "",
          indexSnippet ? `\n近期目录参考：\n${indexSnippet.slice(0, 600)}` : "",
          `\n最多返回 ${maxSelected} 条（按 score 降序）。候选清单：`,
          JSON.stringify(compact),
        ]
      : [
          `Current prompt: ${sanitizeSingleLine(prompt)}`,
          cwd ? `Working directory: ${cwd}` : "",
          project ? `Project filter: ${project}` : "",
          indexSnippet ? `\nRecent index reference:\n${indexSnippet.slice(0, 600)}` : "",
          `\nReturn up to ${maxSelected} items (sorted by score desc). Candidates:`,
          JSON.stringify(compact),
        ];
  return lines.filter(Boolean).join("\n");
}

export function getRecommenderSystemPrompt(maxSelected, language = DEFAULT_LANGUAGE) {
  return getDecisionScoreSystemPrompt(maxSelected, language);
}

export function buildRecommenderUserPrompt(
  { prompt, cwd, project, indexSnippet, manifest, maxSelected },
  language = DEFAULT_LANGUAGE,
) {
  return buildDecisionScoreUserPrompt(
    { prompt, cwd, project, indexSnippet, candidates: manifest, maxSelected },
    language,
  );
}

export function formatHeuristicReason(matched, source, language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  if (locale.templateKey === "zh") {
    return `命中 ${matched} 个关键词（${source}）`;
  }
  return `Matched ${matched} ${matched === 1 ? "keyword" : "keywords"} (${source})`;
}

export function getRecallIntroHeader(language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  if (locale.templateKey === "zh") {
    return "以下为系统根据当前提问自动召回的历史上下文（仅在与当前任务直接相关时自然参考，如需完整细节可调用 L2 检索工具）：";
  }
  return "The following historical context was automatically recalled for the current request (reference it naturally only when directly relevant; use L2 memory tools for full details):";
}

const TARGET_MEMORY_TEMPLATES = Object.freeze({
  zh: Object.freeze({
    title: "# Agent Memory (Unified L0/L1)",
    usageNote:
      "> 跨 Agent 统一记忆（自动合成）：仅在与当前任务直接相关时自然融入，勿生硬提及“记忆中写着”；若与用户当下说法冲突，以当前表述为准。`Recent Conversations` 仅含近期用户原话且长消息以 `…` 截断，切勿替截断处补全或猜测精确数字/细节；需要完整原文、命令或报错时，请调用 L2 工具（`memory_search` / `memory_turns` / `memory_sql`）。",
    compactUsageNote:
      "> 跨 Agent 统一记忆（轻量常驻 compact）：仅在与当前任务直接相关时自然融入，勿生硬提及“记忆中写着”；若与用户当下说法冲突，以当前表述为准。本宿主省略 `Recent Conversations` 正文；需要近期原文、完整对话或命令报错时，请按需调用 `memory_read` / `memory_search` / `memory_turns` / `memory_sql`。",
    explicitHeading: "## 置顶显式记忆 (Pinned Explicit Memories)",
    recentHeading: "## 近期会话原文 (Recent Conversations · 仅用户消息，倒序，|||| 分隔)",
    indexHeading: "## 近期历史目录 (L1 Index)",
  }),
  en: Object.freeze({
    title: "# Agent Memory (Unified L0/L1)",
    usageNote:
      "> Unified cross-agent memory (auto-synthesized): integrate naturally only when directly relevant to the current task without awkwardly mentioning \"according to memory\"; if anything conflicts with what the user says now, follow the user's current statement. `Recent Conversations` contains only recent user messages with long messages truncated using `…` — never extrapolate or guess exact numbers/details past truncation; when you need full transcripts, commands, or error logs, call the L2 tools (`memory_search` / `memory_turns` / `memory_sql`).",
    compactUsageNote:
      "> Unified cross-agent memory (compact profile): integrate naturally only when directly relevant to the current task without awkwardly mentioning \"according to memory\"; if anything conflicts with what the user says now, follow the user's current statement. `Recent Conversations` is omitted for this host; call `memory_read` / `memory_search` / `memory_turns` / `memory_sql` on demand when you need recent excerpts, full transcripts, commands, or error logs.",
    explicitHeading: "## Pinned Explicit Memories",
    recentHeading: "## Recent Conversations (User messages only, reverse chronological, separated by ||||)",
    indexHeading: "## Recent History Index (L1 Index)",
  }),
});

export function formatMarkdownTruncationFooter(language = DEFAULT_LANGUAGE, kind = "budget") {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  if (locale.templateKey === "zh") {
    if (kind === "recent") return "- …（因字节预算限制，更早的近期会话已省略；按需调用 `memory_read` / `memory_search`）";
    if (kind === "index") return "- …（因预算限制，更早的历史索引已省略；按需调用 `memory_read` / `memory_search`）";
    return "…（已按预算上限截断）";
  }
  if (kind === "recent") return "- … (older recent excerpts omitted due to byte budget; call `memory_read` / `memory_search`)";
  if (kind === "index") return "- … (older index entries omitted due to budget; call `memory_read` / `memory_search`)";
  return "… (truncated to budget)";
}

export function getTargetMemoryTemplates(language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  return TARGET_MEMORY_TEMPLATES[locale.templateKey];
}

const MCP_RESOURCE_EMPTY_STATES = Object.freeze({
  zh: Object.freeze({
    "memory://EXPLICIT.md": "尚未保存任何置顶显式记忆。可使用 `memory_save` 或 `agent-memory remember` 添加。",
    "memory://MEMORY.md": "MEMORY.md 尚未初始化。请运行 `agent-memory sync` 或 `agent-memory dream` 生成。",
    "memory://RECENT.md": "RECENT.md 尚未初始化。请运行 `agent-memory sync` 或 `agent-memory recent` 生成。",
    "memory://INDEX.md": "INDEX.md 尚未初始化。请运行 `agent-memory sync` 或 `agent-memory dream` 生成。",
  }),
  en: Object.freeze({
    "memory://EXPLICIT.md":
      "No explicit pinned memories have been saved yet. Use memory_save or `agent-memory remember` to add one.",
    "memory://MEMORY.md":
      "MEMORY.md has not been initialized yet. Run `agent-memory sync` or `agent-memory dream` to generate it.",
    "memory://RECENT.md":
      "RECENT.md has not been initialized yet. Run `agent-memory sync` or `agent-memory recent` to generate it.",
    "memory://INDEX.md":
      "INDEX.md has not been initialized yet. Run `agent-memory sync` or `agent-memory dream` to generate it.",
  }),
});

export function getMcpResourceEmptyState(uri, language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  const table = MCP_RESOURCE_EMPTY_STATES[locale.templateKey];
  return Object.hasOwn(table, uri) ? table[uri] : "";
}

const MCP_RESOURCE_DISABLED_STATES = Object.freeze({
  zh: Object.freeze({
    "memory://EXPLICIT.md":
      "EXPLICIT.md 已在 config.json 中禁用（`explicitMemories.enabled: false`）。请在 config.json 中启用 `explicitMemories` 以渲染置顶显式记忆。",
    "memory://RECENT.md":
      "RECENT.md 已在 config.json 中禁用（`recentConversations.enabled: false`）。请在 config.json 中启用 `recentConversations` 以生成近期会话摘要。",
  }),
  en: Object.freeze({
    "memory://EXPLICIT.md":
      "EXPLICIT.md is disabled in config.json (`explicitMemories.enabled: false`). Enable `explicitMemories` in config.json to render explicit pinned memories.",
    "memory://RECENT.md":
      "RECENT.md is disabled in config.json (`recentConversations.enabled: false`). Enable `recentConversations` in config.json to generate recent conversation summaries.",
  }),
});

export function getMcpResourceDisabledState(uri, language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  const table = MCP_RESOURCE_DISABLED_STATES[locale.templateKey];
  return Object.hasOwn(table, uri) ? table[uri] : "";
}

export function getRecommenderFallbackReason(language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  if (locale.templateKey === "zh") {
    return "由侧模型选中";
  }
  return "side-model selected";
}

export function formatOmittedTurnsMarker(omittedCount, language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  if (locale.templateKey === "zh") {
    return `[... 已省略 ${omittedCount} 条 ...]`;
  }
  return `[... ${omittedCount} omitted ...]`;
}

export function formatExplicitMemoryBudgetFooter(omittedCount, language = DEFAULT_LANGUAGE) {
  const locale = resolveLocale(language, DEFAULT_LANGUAGE);
  if (locale.templateKey === "zh") {
    return `- …（因字符预算限制，另有 ${omittedCount} 条置顶记忆未显示）`;
  }
  return `- … (+${omittedCount} more pinned memories omitted due to budget)`;
}
