/**
 * Multi-format local import and portable export for explicit memories and chat history.
 * Zero LLM calls, zero network requests, and zero Git commits on all write paths.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  stripMemoryMarkers,
  stripPrivateTags as stripPrivateTagBlocks,
  stripSystemWrappers,
} from "./message-clean.mjs";
import {
  createStoreApi,
  importExplicitMemories,
  ingestBatch,
  withArchiveDb,
  withReadonlyDb,
} from "./store.mjs";
import { injectTargets } from "./targets.mjs";
import { atomicWriteText, sanitizeSingleLine, toIsoAndMs, withLock } from "./utils.mjs";

export const EXPLICIT_IMPORT_FORMATS = Object.freeze(["json", "markdown", "mem0"]);
export const CONVERSATION_IMPORT_FORMATS = Object.freeze(["claude-export", "chatgpt"]);
export const IMPORT_FORMATS = Object.freeze([
  ...EXPLICIT_IMPORT_FORMATS,
  ...CONVERSATION_IMPORT_FORMATS,
]);
export const EXPORT_FORMATS = Object.freeze(["json", "markdown"]);
const VALID_EXPORT_STATUSES = Object.freeze(["active", "forgotten", "all"]);

const EXPORT_PAGE_SIZE = 500;
const GENERIC_MARKDOWN_HEADINGS = new Set([
  "agent memory export",
  "explicit memories",
  "memories",
  "uncategorized",
]);

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function cleanText(raw, { source = "import", role = "explicit", stripPrivateTags = true } = {}) {
  const shouldStrip = stripPrivateTags !== false;
  let text = String(raw ?? "");
  if (shouldStrip) {
    text = stripPrivateTagBlocks(text);
  }
  text = stripSystemWrappers(text, { source, role, stripPrivateTags: shouldStrip });
  text = stripMemoryMarkers(text);
  return text.trim();
}

function cleanTag(raw, { stripPrivateTags = true } = {}) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const shouldStrip = stripPrivateTags !== false;
  let text = String(raw);
  if (shouldStrip) {
    text = stripPrivateTagBlocks(text);
  }
  text = stripSystemWrappers(text, { source: "import", role: "explicit", stripPrivateTags: shouldStrip });
  text = sanitizeSingleLine(stripMemoryMarkers(text));
  return text || null;
}

/**
 * Compute deterministic SHA-256 source_fingerprint prefixed with `import:<format>:`.
 */
export function computeSourceFingerprint(format, { content, category = null, project = null } = {}) {
  const fmt = String(format || "unknown").trim().toLowerCase();
  const payload = JSON.stringify({
    content: String(content ?? "").trim(),
    category: category ? String(category).trim().toLowerCase() : "",
    project: project ? String(project).trim().toLowerCase() : "",
  });
  return `import:${fmt}:${sha256Hex(payload)}`;
}

function withOptionalReadonlyDb(dbPath, fn) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return fn(null);
  }
  const resolved = fs.realpathSync(dbPath);
  if (!fs.existsSync(`${resolved}-wal`)) {
    let db = null;
    try {
      db = new DatabaseSync(`file:${encodeURI(resolved)}?mode=ro&immutable=1`, {
        readOnly: true,
        timeout: 5000,
      });
      db.exec("PRAGMA query_only = ON;");
      return fn(db);
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }
  return withReadonlyDb(resolved, fn);
}

function normalizeTimestampMs(raw, fallbackDate = new Date()) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
    return toIsoAndMs(ms, fallbackDate);
  }
  return toIsoAndMs(raw, fallbackDate);
}

function parseJsonStrict(rawText, formatLabel) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON for '${formatLabel}' import: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error(`Invalid '${formatLabel}' payload: expected a JSON object or array`);
  }
  return parsed;
}

function extractArrayContainer(parsed, keys, formatLabel) {
  if (Array.isArray(parsed)) return parsed;
  for (const key of keys) {
    if (Array.isArray(parsed[key])) return parsed[key];
  }
  throw new Error(
    `Invalid '${formatLabel}' payload: expected a JSON array or an object with one of [${keys.join(", ")}]`,
  );
}

/**
 * Parse portable JSON explicit memories (`agent-memory export --format json` or generic JSON array).
 */
export function parseJsonImport(
  rawText,
  { defaultCategory = null, defaultProject = null, stripPrivateTags = true } = {},
) {
  const parsed = parseJsonStrict(rawText, "json");
  const rows = extractArrayContainer(parsed, ["memories", "items", "data", "results"], "json");
  const records = [];
  const invalidItems = [];
  const skippedItems = [];

  for (let i = 0; i < rows.length; i += 1) {
    const item = rows[i];
    if (typeof item === "string") {
      const content = cleanText(item, { source: "import:json", role: "explicit", stripPrivateTags });
      if (!content) {
        invalidItems.push({ index: i, reason: "Empty memory content" });
        continue;
      }
      const category = cleanTag(defaultCategory, { stripPrivateTags });
      const project = cleanTag(defaultProject, { stripPrivateTags });
      records.push({
        index: i,
        content,
        category,
        project,
        source: "import:json",
        sourceFingerprint: computeSourceFingerprint("json", { content, category, project }),
      });
      continue;
    }

    if (!item || typeof item !== "object" || Array.isArray(item)) {
      invalidItems.push({ index: i, reason: "Entry must be an object or non-empty string" });
      continue;
    }

    if (typeof item.status === "string" && item.status.trim().toLowerCase() === "forgotten") {
      skippedItems.push({ index: i, reason: "Status is forgotten" });
      continue;
    }

    const rawContent = item.content ?? item.memory ?? item.text;
    if (typeof rawContent !== "string") {
      invalidItems.push({ index: i, reason: "Missing string 'content' field" });
      continue;
    }
    const content = cleanText(rawContent, { source: "import:json", role: "explicit", stripPrivateTags });
    if (!content) {
      invalidItems.push({ index: i, reason: "Empty content after redaction" });
      continue;
    }

    const category = cleanTag(item.category ?? defaultCategory, { stripPrivateTags });
    const project = cleanTag(item.project ?? defaultProject, { stripPrivateTags });
    records.push({
      index: i,
      content,
      category,
      project,
      source: "import:json",
      sourceFingerprint: computeSourceFingerprint("json", { content, category, project }),
      createdAt: item.created_at ?? item.createdAt ?? undefined,
      updatedAt: item.updated_at ?? item.updatedAt ?? undefined,
    });
  }

  return { total: rows.length, records, invalidItems, skippedItems };
}

/**
 * Parse mem0 bulk JSON export (`[{ id, memory, categories, metadata, ... }]` or `{ results: [...] }`).
 */
export function parseMem0Import(
  rawText,
  { defaultCategory = null, defaultProject = null, stripPrivateTags = true } = {},
) {
  const parsed = parseJsonStrict(rawText, "mem0");
  const rows = extractArrayContainer(parsed, ["results", "memories", "data"], "mem0");
  const records = [];
  const invalidItems = [];

  for (let i = 0; i < rows.length; i += 1) {
    const item = rows[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      invalidItems.push({ index: i, reason: "mem0 entry must be an object" });
      continue;
    }
    const rawContent = item.memory ?? item.content ?? item.text ?? item.data?.memory;
    if (typeof rawContent !== "string") {
      invalidItems.push({ index: i, reason: "Missing string 'memory' field" });
      continue;
    }
    const content = cleanText(rawContent, { source: "import:mem0", role: "explicit", stripPrivateTags });
    if (!content) {
      invalidItems.push({ index: i, reason: "Empty content after redaction" });
      continue;
    }

    let rawCategory = item.category;
    if (!rawCategory && Array.isArray(item.categories)) {
      rawCategory = item.categories.find((c) => typeof c === "string" && c.trim());
    }
    if (!rawCategory && item.metadata && typeof item.metadata === "object") {
      rawCategory = item.metadata.category;
      if (!rawCategory && Array.isArray(item.metadata.categories)) {
        rawCategory = item.metadata.categories.find((c) => typeof c === "string" && c.trim());
      }
    }
    const rawProject =
      item.project ??
      (item.metadata && typeof item.metadata === "object" ? item.metadata.project : null) ??
      defaultProject;

    const category = cleanTag(rawCategory ?? defaultCategory, { stripPrivateTags });
    const project = cleanTag(rawProject, { stripPrivateTags });
    records.push({
      index: i,
      content,
      category,
      project,
      source: "import:mem0",
      sourceFingerprint: computeSourceFingerprint("mem0", { content, category, project }),
      createdAt: item.created_at ?? item.createdAt ?? undefined,
      updatedAt: item.updated_at ?? item.updatedAt ?? undefined,
    });
  }

  return { total: rows.length, records, invalidItems, skippedItems: [] };
}

function parseMarkdownBulletTags(rawBody) {
  const match = rawBody.match(/^\[([^\]]+)\]\s*([\s\S]*)$/);
  if (!match) {
    return { category: null, project: null, body: rawBody };
  }
  const tagText = match[1];
  const body = match[2];
  const parts = tagText
    .split("|")
    .map((p) => p.trim())
    .filter(Boolean);

  let category = null;
  let project = null;
  for (const part of parts) {
    if (/^mem_[0-9a-f]+$/i.test(part)) {
      continue;
    }
    const projectMatch = part.match(/^project\s*:\s*(.+)$/i);
    if (projectMatch) {
      project = projectMatch[1].trim();
      continue;
    }
    const categoryMatch = part.match(/^category\s*:\s*(.+)$/i);
    if (categoryMatch) {
      category = categoryMatch[1].trim();
      continue;
    }
    if (!category) {
      category = part;
    }
  }
  return { category, project, body };
}

/**
 * Parse portable Markdown explicit memories (`agent-memory export --format markdown` or bullet lists).
 */
export function parseMarkdownImport(
  rawText,
  { defaultCategory = null, defaultProject = null, stripPrivateTags = true } = {},
) {
  if (typeof rawText !== "string") {
    throw new Error("Invalid 'markdown' payload: expected UTF-8 text");
  }
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  let idx = 0;
  let frontmatterCategory = null;
  let frontmatterProject = null;

  // Optional YAML frontmatter at top of document
  if (lines[0]?.trim() === "---") {
    let endIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === "---") {
        endIdx = i;
        break;
      }
    }
    if (endIdx !== -1) {
      for (let i = 1; i < endIdx; i += 1) {
        const kv = lines[i].match(/^\s*(category|project)\s*:\s*(.+?)\s*$/i);
        if (!kv) continue;
        const val = kv[2].replace(/^["']|["']$/g, "").trim();
        if (kv[1].toLowerCase() === "category" && val) frontmatterCategory = val;
        if (kv[1].toLowerCase() === "project" && val) frontmatterProject = val;
      }
      idx = endIdx + 1;
    }
  }

  let sectionCategory = null;
  const rawBullets = [];

  for (; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("<!--")) {
      continue;
    }

    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const heading = headingMatch[1].trim();
      sectionCategory = GENERIC_MARKDOWN_HEADINGS.has(heading.toLowerCase()) ? null : heading;
      continue;
    }

    const bulletMatch = line.match(/^\s*(?:[-*+]|\d+[.)])\s(.*)$/);
    const emptyBulletMatch = !bulletMatch && /^\s*(?:[-*+]|\d+[.)])\s*$/.test(line);
    if (bulletMatch || emptyBulletMatch) {
      const bodyLines = [bulletMatch ? bulletMatch[1] : ""];
      // Collect 2-space indented continuation lines belonging to this bullet
      while (idx + 1 < lines.length && /^(?: {2}|\t)/.test(lines[idx + 1]) && !/^\s*(?:[-*+]|\d+[.)])\s/.test(lines[idx + 1])) {
        idx += 1;
        bodyLines.push(lines[idx].replace(/^(?: {2}|\t)/, ""));
      }
      rawBullets.push({
        index: rawBullets.length,
        sectionCategory,
        rawBody: bodyLines.join("\n"),
      });
    }
  }

  const records = [];
  const invalidItems = [];
  for (const item of rawBullets) {
    const { category: tagCat, project: tagProj, body } = parseMarkdownBulletTags(item.rawBody);
    const content = cleanText(body, { source: "import:markdown", role: "explicit", stripPrivateTags });
    if (!content) {
      invalidItems.push({ index: item.index, reason: "Empty markdown list item after redaction" });
      continue;
    }
    const category = cleanTag(tagCat ?? item.sectionCategory ?? defaultCategory ?? frontmatterCategory, {
      stripPrivateTags,
    });
    const project = cleanTag(tagProj ?? defaultProject ?? frontmatterProject, { stripPrivateTags });
    records.push({
      index: item.index,
      content,
      category,
      project,
      source: "import:markdown",
      sourceFingerprint: computeSourceFingerprint("markdown", { content, category, project }),
    });
  }

  return { total: rawBullets.length, records, invalidItems, skippedItems: [] };
}

function extractClaudeMessageText(msg) {
  if (typeof msg.text === "string" && msg.text.trim()) {
    return msg.text;
  }
  if (typeof msg.content === "string") {
    return msg.content;
  }
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const block of msg.content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object" && typeof block.text === "string") {
        if (!block.type || block.type === "text") {
          parts.push(block.text);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Parse Claude.ai `conversations.json` export into sessions and messages for `ingestBatch`.
 */
export function parseClaudeExport(
  rawText,
  { defaultProject = null, stripPrivateTags = true, now = new Date() } = {},
) {
  const parsed = parseJsonStrict(rawText, "claude-export");
  const conversations = extractArrayContainer(parsed, ["conversations", "data", "items"], "claude-export");
  const sessions = [];
  const messages = [];
  const invalidItems = [];
  const seenMsgIds = new Set();
  let totalMessages = 0;

  for (let cIdx = 0; cIdx < conversations.length; cIdx += 1) {
    const conv = conversations[cIdx];
    if (!conv || typeof conv !== "object" || Array.isArray(conv)) {
      invalidItems.push({ index: cIdx, reason: "Conversation entry must be an object" });
      continue;
    }
    const rawMsgs = Array.isArray(conv.chat_messages)
      ? conv.chat_messages
      : Array.isArray(conv.messages)
        ? conv.messages
        : null;
    if (!rawMsgs) {
      invalidItems.push({ index: cIdx, reason: "Conversation missing 'chat_messages' array" });
      continue;
    }

    const title = cleanTag(conv.name ?? conv.title ?? "", { stripPrivateTags }) || "";
    const createdTs = normalizeTimestampMs(conv.created_at ?? conv.createdAt, now);
    const updatedTs = normalizeTimestampMs(conv.updated_at ?? conv.updatedAt ?? createdTs.ms, new Date(createdTs.ms));
    const convKey = sanitizeSingleLine(conv.uuid || conv.id || "") || sha256Hex(`${cIdx}:${title}:${createdTs.iso}`).slice(0, 16);
    const sessionId = `claude-export:${convKey}`;
    const project = cleanTag(conv.project ?? defaultProject, { stripPrivateTags });

    let sessionMsgCount = 0;
    for (let mIdx = 0; mIdx < rawMsgs.length; mIdx += 1) {
      totalMessages += 1;
      const msg = rawMsgs[mIdx];
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        invalidItems.push({ index: `${cIdx}:${mIdx}`, reason: "Message entry must be an object" });
        continue;
      }
      const rawSender = String(msg.sender ?? msg.role ?? "").trim().toLowerCase();
      let role = null;
      if (rawSender === "human" || rawSender === "user") role = "user";
      else if (rawSender === "assistant" || rawSender === "claude") role = "assistant";
      if (!role) {
        invalidItems.push({ index: `${cIdx}:${mIdx}`, reason: `Unsupported message role '${rawSender || "(empty)"}'` });
        continue;
      }

      const content = cleanText(extractClaudeMessageText(msg), {
        source: "claude-export",
        role,
        stripPrivateTags,
      });
      if (!content) {
        invalidItems.push({ index: `${cIdx}:${mIdx}`, reason: "Empty message content after redaction" });
        continue;
      }

      const msgTs = normalizeTimestampMs(msg.created_at ?? msg.createdAt ?? createdTs.ms, new Date(createdTs.ms));
      const rawMsgKey = sanitizeSingleLine(msg.uuid || msg.id || "");
      const msgKey = rawMsgKey || sha256Hex(`${sessionId}:${mIdx}:${role}:${msgTs.ms}:${content}`).slice(0, 20);
      const messageId = `claude-export:${convKey}:${msgKey}`;
      if (seenMsgIds.has(messageId)) {
        continue;
      }
      seenMsgIds.add(messageId);
      messages.push({
        id: messageId,
        session_id: sessionId,
        source: "claude-export",
        role,
        content,
        model: cleanTag(msg.model, { stripPrivateTags }),
        created_at: msgTs.iso,
        created_at_ms: msgTs.ms,
      });
      sessionMsgCount += 1;
    }

    if (sessionMsgCount > 0) {
      sessions.push({
        id: sessionId,
        source: "claude-export",
        title,
        project,
        created_at: createdTs.iso,
        created_at_ms: createdTs.ms,
        updated_at: updatedTs.iso,
        updated_at_ms: updatedTs.ms,
      });
    }
  }

  return { total: totalMessages, sessions, messages, invalidItems };
}

function extractChatGptMessageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!content || typeof content !== "object") return "";
  if (Array.isArray(content.parts)) {
    const parts = [];
    for (const part of content.parts) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object" && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    return parts.join("\n");
  }
  if (typeof content.text === "string") return content.text;
  return "";
}

function collectChatGptLinearNodes(conv) {
  const mapping = conv.mapping;
  if (mapping && typeof mapping === "object" && !Array.isArray(mapping)) {
    if (typeof conv.current_node === "string" && Object.hasOwn(mapping, conv.current_node)) {
      const chain = [];
      const visited = new Set();
      let curId = conv.current_node;
      while (curId && Object.hasOwn(mapping, curId) && !visited.has(curId)) {
        visited.add(curId);
        const node = mapping[curId];
        chain.push({ nodeId: curId, message: node?.message || null });
        curId = typeof node?.parent === "string" ? node.parent : null;
      }
      chain.reverse();
      return chain;
    }
    return Object.entries(mapping)
      .map(([nodeId, node]) => ({
        nodeId,
        message: node?.message || null,
        createTime: Number(node?.message?.create_time) || 0,
      }))
      .sort((a, b) => a.createTime - b.createTime);
  }
  if (Array.isArray(conv.messages)) {
    return conv.messages.map((message, idx) => ({ nodeId: String(idx), message }));
  }
  return null;
}

/**
 * Parse ChatGPT `conversations.json` export into sessions and messages for `ingestBatch`.
 */
export function parseChatGptExport(
  rawText,
  { defaultProject = null, stripPrivateTags = true, now = new Date() } = {},
) {
  const parsed = parseJsonStrict(rawText, "chatgpt");
  const conversations = extractArrayContainer(parsed, ["conversations", "data", "items"], "chatgpt");
  const sessions = [];
  const messages = [];
  const invalidItems = [];
  const seenMsgIds = new Set();
  let totalMessages = 0;

  for (let cIdx = 0; cIdx < conversations.length; cIdx += 1) {
    const conv = conversations[cIdx];
    if (!conv || typeof conv !== "object" || Array.isArray(conv)) {
      invalidItems.push({ index: cIdx, reason: "Conversation entry must be an object" });
      continue;
    }
    const nodes = collectChatGptLinearNodes(conv);
    if (!nodes) {
      invalidItems.push({ index: cIdx, reason: "Conversation missing 'mapping' object or 'messages' array" });
      continue;
    }

    const title = cleanTag(conv.title ?? conv.name ?? "", { stripPrivateTags }) || "";
    const createdTs = normalizeTimestampMs(conv.create_time ?? conv.created_at, now);
    const updatedTs = normalizeTimestampMs(conv.update_time ?? conv.updated_at ?? createdTs.ms, new Date(createdTs.ms));
    const convKey =
      sanitizeSingleLine(conv.id || conv.conversation_id || "") ||
      sha256Hex(`${cIdx}:${title}:${createdTs.iso}`).slice(0, 16);
    const sessionId = `chatgpt:${convKey}`;
    const project = cleanTag(conv.project ?? defaultProject, { stripPrivateTags });

    let sessionMsgCount = 0;
    for (let mIdx = 0; mIdx < nodes.length; mIdx += 1) {
      const { nodeId, message } = nodes[mIdx];
      if (!message || typeof message !== "object") continue;

      const rawRole = String(message.author?.role ?? message.role ?? "").trim().toLowerCase();
      // ChatGPT exports routinely include hidden root/system/tool nodes; ignore non-user/assistant turns cleanly.
      if (rawRole === "system" || rawRole === "tool" || rawRole === "") continue;
      if (rawRole !== "user" && rawRole !== "assistant") {
        totalMessages += 1;
        invalidItems.push({ index: `${cIdx}:${mIdx}`, reason: `Unsupported message role '${rawRole}'` });
        continue;
      }

      totalMessages += 1;
      const content = cleanText(extractChatGptMessageText(message), {
        source: "chatgpt",
        role: rawRole,
        stripPrivateTags,
      });
      if (!content) {
        invalidItems.push({ index: `${cIdx}:${mIdx}`, reason: "Empty message content after redaction" });
        continue;
      }

      const msgTs = normalizeTimestampMs(message.create_time ?? message.created_at ?? createdTs.ms, new Date(createdTs.ms));
      const rawMsgKey = sanitizeSingleLine(message.id || nodeId || "");
      const msgKey = rawMsgKey || sha256Hex(`${sessionId}:${mIdx}:${rawRole}:${msgTs.ms}:${content}`).slice(0, 20);
      const messageId = `chatgpt:${convKey}:${msgKey}`;
      if (seenMsgIds.has(messageId)) {
        continue;
      }
      seenMsgIds.add(messageId);
      const model = cleanTag(
        message.metadata?.model_slug ?? message.metadata?.default_model_slug ?? message.model ?? null,
        { stripPrivateTags },
      );
      messages.push({
        id: messageId,
        session_id: sessionId,
        source: "chatgpt",
        role: rawRole,
        content,
        model,
        created_at: msgTs.iso,
        created_at_ms: msgTs.ms,
      });
      sessionMsgCount += 1;
    }

    if (sessionMsgCount > 0) {
      sessions.push({
        id: sessionId,
        source: "chatgpt",
        title,
        project,
        created_at: createdTs.iso,
        created_at_ms: createdTs.ms,
        updated_at: updatedTs.iso,
        updated_at_ms: updatedTs.ms,
      });
    }
  }

  return { total: totalMessages, sessions, messages, invalidItems };
}

function countExistingMessages(db, messageList) {
  if (!db || messageList.length === 0) return 0;
  const hasMessages = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
    .get();
  if (!hasMessages) return 0;
  const existsStmt = db.prepare("SELECT 1 FROM messages WHERE id = ? LIMIT 1");
  let existing = 0;
  for (const m of messageList) {
    if (existsStmt.get(m.id)) existing += 1;
  }
  return existing;
}

/**
 * Import explicit memories or conversation history from a local file.
 */
export async function runImport(
  cfg,
  {
    format,
    filePath,
    dryRun = false,
    project = null,
    category = null,
    noInject = false,
    now = new Date(),
  } = {},
) {
  const fmt = String(format ?? "").trim().toLowerCase();
  if (!IMPORT_FORMATS.includes(fmt)) {
    throw new Error(
      `Unsupported import format '${format || ""}'. Supported formats: ${IMPORT_FORMATS.join(", ")}`,
    );
  }
  const rawPath = String(filePath ?? "").trim();
  if (!rawPath) {
    throw new Error(`Import file path is required. Usage: agent-memory import ${fmt} <path>`);
  }
  const resolvedPath = path.resolve(rawPath);
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    throw new Error(`Import file not found: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Import path is not a regular file: ${resolvedPath}`);
  }

  const rawText = fs.readFileSync(resolvedPath, "utf8");
  const shouldStripPrivate = cfg?.privacy?.stripPrivateTags !== false;
  const defaultCategory = cleanTag(category, { stripPrivateTags: shouldStripPrivate });
  const defaultProject = cleanTag(project, { stripPrivateTags: shouldStripPrivate });

  if (EXPLICIT_IMPORT_FORMATS.includes(fmt)) {
    const parsed =
      fmt === "json"
        ? parseJsonImport(rawText, { defaultCategory, defaultProject, stripPrivateTags: shouldStripPrivate })
        : fmt === "markdown"
          ? parseMarkdownImport(rawText, { defaultCategory, defaultProject, stripPrivateTags: shouldStripPrivate })
          : parseMem0Import(rawText, { defaultCategory, defaultProject, stripPrivateTags: shouldStripPrivate });

    const preSkipped = parsed.skippedItems.length;

    const result = await withLock(
      cfg.lockPath,
      () => {
        const importRes = dryRun
          ? withOptionalReadonlyDb(cfg.archiveDbPath, (db) =>
              importExplicitMemories(db, parsed.records, {
                dryRun: true,
                stripPrivateTags: shouldStripPrivate,
                now,
              }),
            )
          : withArchiveDb(cfg.archiveDbPath, (db) =>
              importExplicitMemories(db, parsed.records, {
                dryRun: false,
                stripPrivateTags: shouldStripPrivate,
                now,
              }),
            );

        const inject = !dryRun && !noInject && importRes.inserted > 0 ? injectTargets(cfg) : null;
        const allInvalid = [...parsed.invalidItems, ...importRes.invalidItems];
        return {
          format: fmt,
          kind: "explicit",
          path: resolvedPath,
          dryRun: Boolean(dryRun),
          total: parsed.total,
          inserted: importRes.inserted,
          skipped: preSkipped + importRes.skipped,
          invalid: allInvalid.length,
          ids: importRes.ids,
          invalidItems: allInvalid,
          inject,
        };
      },
      { enabled: !dryRun },
    );

    return result;
  }

  // Conversation archive formats: claude-export, chatgpt
  const parsed =
    fmt === "claude-export"
      ? parseClaudeExport(rawText, { defaultProject, stripPrivateTags: shouldStripPrivate, now })
      : parseChatGptExport(rawText, { defaultProject, stripPrivateTags: shouldStripPrivate, now });

  return await withLock(
    cfg.lockPath,
    () => {
      if (dryRun) {
        const existingCount = withOptionalReadonlyDb(cfg.archiveDbPath, (db) =>
          countExistingMessages(db, parsed.messages),
        );
        return {
          format: fmt,
          kind: "conversations",
          path: resolvedPath,
          dryRun: true,
          total: parsed.total,
          sessions: parsed.sessions.length,
          sessionsUpserted: parsed.sessions.length,
          inserted: Math.max(0, parsed.messages.length - existingCount),
          skipped: existingCount,
          invalid: parsed.invalidItems.length,
          invalidItems: parsed.invalidItems,
          inject: null,
        };
      }

      const batchRes = withArchiveDb(cfg.archiveDbPath, (db) =>
        ingestBatch(
          db,
          { sessions: parsed.sessions, messages: parsed.messages },
          { stripPrivateTags: shouldStripPrivate, alreadyCleaned: true },
        ),
      );
      const skipped = Math.max(0, parsed.messages.length - batchRes.messagesInserted);
      return {
        format: fmt,
        kind: "conversations",
        path: resolvedPath,
        dryRun: false,
        total: parsed.total,
        sessions: parsed.sessions.length,
        sessionsUpserted: batchRes.sessionsUpserted,
        inserted: batchRes.messagesInserted,
        skipped,
        invalid: parsed.invalidItems.length,
        invalidItems: parsed.invalidItems,
        inject: null,
      };
    },
    { enabled: !dryRun },
  );
}

function serializeExportMarkdown(memories, { exportedAt }) {
  const lines = [
    "# Agent Memory Export",
    "",
    `<!-- exportedAt: ${exportedAt} | count: ${memories.length} -->`,
    "",
  ];
  for (const m of memories) {
    const tags = [];
    if (m.category) tags.push(sanitizeSingleLine(m.category));
    if (m.project) tags.push(`project:${sanitizeSingleLine(m.project)}`);
    const prefix = tags.length > 0 ? `- [${tags.join(" | ")}] ` : "- ";
    const contentLines = String(m.content || "").split("\n");
    lines.push(`${prefix}${contentLines[0]}`);
    for (let i = 1; i < contentLines.length; i += 1) {
      lines.push(`  ${contentLines[i]}`);
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Export explicit memories to portable JSON or Markdown format.
 */
export function runExport(
  cfg,
  {
    format = "json",
    out = null,
    category = null,
    project = null,
    status = "active",
    now = new Date(),
  } = {},
) {
  const fmt = String(format ?? "json").trim().toLowerCase();
  if (!EXPORT_FORMATS.includes(fmt)) {
    throw new Error(`Unsupported export format '${format}'. Supported formats: ${EXPORT_FORMATS.join(", ")}`);
  }
  const safeStatus = String(status ?? "active").trim().toLowerCase();
  if (!VALID_EXPORT_STATUSES.includes(safeStatus)) {
    throw new Error(
      `Invalid export status '${status}'. Supported statuses: ${VALID_EXPORT_STATUSES.join(", ")}`,
    );
  }

  const store = createStoreApi(cfg);
  const allRows = [];
  let offset = 0;
  while (true) {
    const page = store.listExplicit({
      status: safeStatus,
      category,
      project,
      limit: EXPORT_PAGE_SIZE,
      offset,
    });
    allRows.push(...page);
    if (page.length < EXPORT_PAGE_SIZE) break;
    offset += EXPORT_PAGE_SIZE;
  }

  const memories = [];
  for (const row of allRows) {
    const content = cleanText(row.content, {
      source: row.source || "explicit",
      role: "explicit",
      stripPrivateTags: true,
    });
    if (!content) continue;
    const cleanCategory = cleanTag(row.category, { stripPrivateTags: true });
    const cleanProject = cleanTag(row.project, { stripPrivateTags: true });
    memories.push({
      id: row.id,
      content,
      category: cleanCategory,
      project: cleanProject,
      source: row.source || "explicit",
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  const exportedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  const jsonPayload = {
    version: 1,
    format: "agent-memory-json",
    exportedAt,
    count: memories.length,
    memories,
  };
  const serialized =
    fmt === "json"
      ? `${JSON.stringify(jsonPayload, null, 2)}\n`
      : serializeExportMarkdown(memories, { exportedAt });

  const outPath = out ? path.resolve(String(out).trim()) : null;
  if (outPath) {
    atomicWriteText(outPath, serialized, { mode: 0o600, dirMode: 0o700 });
    return {
      format: fmt,
      out: outPath,
      count: memories.length,
      bytes: Buffer.byteLength(serialized, "utf8"),
      exportedAt,
    };
  }

  if (fmt === "json") {
    return jsonPayload;
  }
  return {
    format: "markdown",
    exportedAt,
    count: memories.length,
    content: serialized,
  };
}
