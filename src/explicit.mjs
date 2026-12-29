/**
 * Explicit memory workflows (save, list, forget) with process locking,
 * immediate target refresh, and bounded Markdown rendering.
 * Zero LLM calls, zero network requests, and zero Git commits on the write path.
 */

import { isEnabled, isProjectExcluded, normalizeProjectPath } from "./config.mjs";
import { DEFAULT_LANGUAGE, formatExplicitMemoryBudgetFooter } from "./i18n.mjs";
import { createStoreApi } from "./store.mjs";
import { injectTargets } from "./targets.mjs";
import { sanitizeSingleLine, stripMemoryMarkers, truncateText, withLock } from "./utils.mjs";

const DEFAULT_MAX_TOTAL_CHARS = 3000;
const DEFAULT_MAX_ENTRY_CHARS = 500;

export function renderExplicitMemoriesWithMeta(
  memories,
  {
    maxTotalChars = DEFAULT_MAX_TOTAL_CHARS,
    maxEntryChars = DEFAULT_MAX_ENTRY_CHARS,
    language = DEFAULT_LANGUAGE,
  } = {},
) {
  const totalCap = Math.max(80, Math.floor(Number(maxTotalChars) || DEFAULT_MAX_TOTAL_CHARS));
  const entryCap = Math.max(32, Math.floor(Number(maxEntryChars) || DEFAULT_MAX_ENTRY_CHARS));

  if (!Array.isArray(memories) || memories.length === 0) {
    return {
      markdown: "",
      totalCount: 0,
      shownCount: 0,
      omittedCount: 0,
      usedChars: 0,
      maxTotalChars: totalCap,
      truncated: false,
    };
  }

  const validMemories = [];
  for (const m of memories) {
    const cleanBody = sanitizeSingleLine(stripMemoryMarkers(m.content || ""));
    if (cleanBody) validMemories.push({ m, cleanBody });
  }
  const totalCount = validMemories.length;
  if (totalCount === 0) {
    return {
      markdown: "",
      totalCount: 0,
      shownCount: 0,
      omittedCount: 0,
      usedChars: 0,
      maxTotalChars: totalCap,
      truncated: false,
    };
  }

  const lines = [];
  let usedChars = 0;
  let omitted = 0;

  for (let i = 0; i < totalCount; i += 1) {
    const { m, cleanBody } = validMemories[i];
    const tags = [m.id];
    if (m.category) tags.push(sanitizeSingleLine(m.category));
    if (m.project) tags.push(`project:${sanitizeSingleLine(m.project)}`);
    const prefix = `- [${tags.join(" | ")}] `;
    const availableForEntry = Math.min(entryCap, Math.max(16, totalCap - prefix.length));
    const line = `${prefix}${truncateText(cleanBody, availableForEntry)}`;

    const sep = lines.length > 0 ? 1 : 0;
    if (usedChars + sep + line.length > totalCap) {
      omitted = totalCount - i;
      break;
    }
    lines.push(line);
    usedChars += sep + line.length;
  }

  if (omitted > 0) {
    const note = formatExplicitMemoryBudgetFooter(omitted, language);
    while (lines.length > 0 && usedChars + 1 + note.length > totalCap) {
      const removed = lines.pop();
      usedChars -= removed.length + (lines.length > 0 ? 1 : 0);
      omitted += 1;
    }
    const finalNote = formatExplicitMemoryBudgetFooter(omitted, language);
    const sep = lines.length > 0 ? 1 : 0;
    if (usedChars + sep + finalNote.length <= totalCap) {
      lines.push(finalNote);
    }
  }

  const markdown = lines.join("\n").slice(0, totalCap).trimEnd();
  return {
    markdown,
    totalCount,
    shownCount: totalCount - omitted,
    omittedCount: omitted,
    usedChars: markdown.length,
    maxTotalChars: totalCap,
    truncated: omitted > 0,
  };
}

export function renderExplicitMemoriesMarkdown(memories, opts = {}) {
  return renderExplicitMemoriesWithMeta(memories, opts).markdown;
}

export function inspectExplicitMemoriesBudget(cfg, memories) {
  if (!isEnabled(cfg?.explicitMemories, true)) {
    return {
      enabled: false,
      markdown: "",
      totalCount: 0,
      shownCount: 0,
      omittedCount: 0,
      usedChars: 0,
      maxTotalChars: cfg?.explicitMemories?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
      truncated: false,
    };
  }
  const meta = renderExplicitMemoriesWithMeta(memories, {
    maxTotalChars: cfg?.explicitMemories?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
    maxEntryChars: cfg?.explicitMemories?.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS,
    language: cfg?.language ?? DEFAULT_LANGUAGE,
  });
  return { enabled: true, ...meta };
}

export function formatExplicitMemoriesMarkdown(cfg, memories) {
  if (!isEnabled(cfg?.explicitMemories, true)) return "";
  return renderExplicitMemoriesMarkdown(memories, {
    maxTotalChars: cfg?.explicitMemories?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
    maxEntryChars: cfg?.explicitMemories?.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS,
    language: cfg?.language ?? DEFAULT_LANGUAGE,
  });
}

function resolveExplicitProjectFilter({ project = null, cwd = null, allowAncestor = undefined } = {}) {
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

export function readExplicitMemoriesWithMeta(
  cfg,
  { project = null, cwd = null, allowAncestor = undefined, includeGlobal = true, store = null } = {},
) {
  if (!isEnabled(cfg?.explicitMemories, true)) {
    return {
      enabled: false,
      markdown: "",
      totalCount: 0,
      shownCount: 0,
      omittedCount: 0,
      usedChars: 0,
      maxTotalChars: cfg?.explicitMemories?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
      truncated: false,
    };
  }
  const scope = resolveExplicitProjectFilter({ project, cwd, allowAncestor });
  if (scope.project && isProjectExcluded(scope.project, cfg?.privacy?.excludedProjects)) {
    return inspectExplicitMemoriesBudget(cfg, []);
  }
  const activeStore = store ?? createStoreApi(cfg);
  const active = activeStore.listExplicit({
    status: "active",
    limit: 200,
    ...(scope.project
      ? {
          project: scope.project,
          allowAncestor: scope.allowAncestor,
          includeGlobal: Boolean(includeGlobal),
          matchProjectPath: true,
        }
      : {}),
  });
  return inspectExplicitMemoriesBudget(cfg, active);
}

export function readExplicitMemoriesMarkdown(cfg, opts = {}) {
  return readExplicitMemoriesWithMeta(cfg, opts).markdown;
}

export async function readExplicitMemoriesMarkdownAsync(
  cfg,
  { store = null, project = null, cwd = null, allowAncestor = undefined, includeGlobal = true } = {},
) {
  if (!isEnabled(cfg?.explicitMemories, true)) return "";
  const scope = resolveExplicitProjectFilter({ project, cwd, allowAncestor });
  if (scope.project && isProjectExcluded(scope.project, cfg?.privacy?.excludedProjects)) {
    return "";
  }
  const activeStore = store ?? createStoreApi(cfg);
  const active = await activeStore.listExplicitAsync({
    status: "active",
    limit: 200,
    ...(scope.project
      ? {
          project: scope.project,
          allowAncestor: scope.allowAncestor,
          includeGlobal: Boolean(includeGlobal),
          matchProjectPath: true,
        }
      : {}),
  });
  return formatExplicitMemoriesMarkdown(cfg, active);
}

export async function saveExplicitMemoryAndRefresh(
  cfg,
  { content, category = null, project = null, source = "explicit", now = new Date() } = {},
) {
  return await withLock(cfg.lockPath, () => {
    const store = createStoreApi(cfg);
    const memory = store.saveExplicit({ content, category, project, source, now });
    const inject = injectTargets(cfg);
    return { memory, inject };
  });
}

export async function editExplicitMemoryAndRefresh(
  cfg,
  {
    id,
    content = undefined,
    category = undefined,
    project = undefined,
    clearCategory = false,
    clearProject = false,
    expectedUpdatedAt = null,
    now = new Date(),
  } = {},
) {
  return await withLock(cfg.lockPath, () => {
    const store = createStoreApi(cfg);
    const memory = store.editExplicit({
      id,
      content,
      category,
      project,
      clearCategory,
      clearProject,
      expectedUpdatedAt,
      now,
    });
    const inject = injectTargets(cfg);
    return { memory, inject };
  });
}

export async function forgetExplicitMemoryAndRefresh(
  cfg,
  { id = null, query = null, category = null, project = null, dryRun = false, now = new Date() } = {},
) {
  return await withLock(
    cfg.lockPath,
    () => {
      const store = createStoreApi(cfg);
      const result = store.forgetExplicit({ id, query, category, project, dryRun, now });
      const inject = !dryRun && result.forgotten ? injectTargets(cfg, { clearIfEmpty: true }) : null;
      return { ...result, inject };
    },
    { enabled: !dryRun },
  );
}

export async function restoreExplicitMemoryAndRefresh(
  cfg,
  { id = null, query = null, category = null, project = null, now = new Date() } = {},
) {
  return await withLock(cfg.lockPath, () => {
    const store = createStoreApi(cfg);
    const result = store.restoreExplicit({ id, query, category, project, now });
    const inject = result.restored ? injectTargets(cfg) : null;
    return { ...result, inject };
  });
}
