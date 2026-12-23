/**
 * Shared utilities: atomic file writes, process lock, CJK-aware FTS5 segmentation,
 * system wrapper stripping, timestamp helpers, and marker-block markdown merging.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MARKER_BEGIN = "<!-- agent-memory:begin -->";
export const MARKER_END = "<!-- agent-memory:end -->";

const MEMORY_MARKER_BEGIN_RE = /<!--\s*agent-memory\s*:\s*begin\s*-->/i;
const MEMORY_MARKER_END_RE = /<!--\s*agent-memory\s*:\s*end\s*-->/gi;
const MEMORY_MARKER_RE = /<!--\s*agent-memory\s*:\s*(?:begin|end)\s*-->/gi;

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const LATIN_TOKEN_RE = /[a-z0-9][a-z0-9._/-]{1,63}/gi;

const LOW_INFO_EXACT = new Set([
  "hi", "hello", "hey", "ok", "okay", "yes", "no", "thanks", "thx", "ty", "good", "nice", "cool",
  "继续", "好的", "好", "嗯", "嗯嗯", "谢谢", "收到", "明白", "可以", "行", "开始", "确认", "是的", "对",
]);

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "what", "when", "where", "how",
  "why", "who", "are", "was", "were", "will", "would", "could", "should", "about", "into",
  "can", "you", "your", "please", "help", "me", "my", "our", "we", "they", "it", "is", "be",
  "的", "了", "吗", "呢", "吧", "啊", "帮我", "请问", "一下", "什么", "怎么", "这个", "那个",
  "我们", "可以", "有没有", "现在", "今天", "刚才",
]);

export function safeChmodSync(targetPath, mode) {
  if (process.platform === "win32" || mode === null || mode === undefined) return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch (err) {
    if (
      err?.code === "ENOENT" ||
      err?.code === "ENOSYS" ||
      err?.code === "EOPNOTSUPP" ||
      err?.code === "EINVAL" ||
      err?.code === "EPERM"
    ) {
      return;
    }
    throw err;
  }
}

export function atomicWriteText(targetPath, content, { mode = 0o600, dirMode = 0o700 } = {}) {
  const mkdirOpts = dirMode !== null && dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true };
  fs.mkdirSync(path.dirname(targetPath), mkdirOpts);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  const writeOpts = mode !== null && mode !== undefined ? { encoding: "utf8", mode } : "utf8";
  fs.writeFileSync(tmpPath, content, writeOpts);
  safeChmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, targetPath);
}

export async function withLock(lockPath, fn, { enabled = true, staleMs = 15 * 60_000 } = {}) {
  if (!enabled) return await fn();
  const lockDir = path.dirname(lockPath);
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  safeChmodSync(lockDir, 0o700);
  let fd = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      safeChmodSync(lockPath, 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      throw new Error(`agent-memory lock is held: ${lockPath}`);
    }
  }
  try {
    return await fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export function sanitizeSingleLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

export function truncateText(text, maxChars = 1200) {
  const s = String(text ?? "").trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

// Timestamps below 1e12 (~year 2001 in ms) are treated as Unix seconds rather than milliseconds.
const UNIX_MS_THRESHOLD = 1e12;

export function toIsoAndMs(raw, fallbackDate = new Date()) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < UNIX_MS_THRESHOLD ? raw * 1000 : raw;
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      const ms = n < UNIX_MS_THRESHOLD ? n * 1000 : n;
      return { iso: new Date(ms).toISOString(), ms };
    }
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      return { iso: dt.toISOString(), ms: dt.getTime() };
    }
  }
  const ms = fallbackDate.getTime();
  return { iso: fallbackDate.toISOString(), ms };
}

export function parseTimeBoundMs(raw, { isEnd = false } = {}) {
  if (!raw || !String(raw).trim()) return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const suffix = isEnd ? "T23:59:59.999Z" : "T00:00:00.000Z";
    const dt = new Date(`${s}${suffix}`);
    return Number.isNaN(dt.getTime()) ? null : dt.getTime();
  }
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

/**
 * Normalize cross-source session IDs so the same session archived from both
 * local collectors (e.g. `agy:<uuid>`) and Obelisk (`antigravity-cli:<uuid>`)
 * deduplicates cleanly.
 */
export function canonicalSessionKey(sessionId) {
  const s = String(sessionId ?? "").trim();
  const colonIdx = s.indexOf(":");
  if (colonIdx > 0) {
    const prefix = s.slice(0, colonIdx);
    if (["agy", "antigravity", "antigravity-cli", "alma", "pi", "claude", "codex"].includes(prefix)) {
      return s.slice(colonIdx + 1);
    }
  }
  return s;
}

const NOISE_TITLE_PATTERNS = [
  /^⏰\s*cron:/i,
  /^generate a title and a git branch name/i,
];

const NOISE_MESSAGE_PATTERNS = [
  /^generate a title and a git branch name for a coding agent\b/i,
  /^check in on the user the way a close friend\b/i,
];

const SYNTHETIC_USER_MESSAGE_PATTERNS = [
  /^agent\s+[0-9a-f-]{8,}\b[\s\S]*?\b(?:finished|needs permission|failed|cancelled)\.\s+server:/i,
  /^\[background update posted in this thread while idle\b/i,
  /^\[context:\s*<reminder>/i,
  /^\[the\s+\d+\s+earliest messages of this conversation were left out\b/i,
  /^<context_from_earlier_conversation>/i,
];

export function isSyntheticUserMessage(text) {
  const clean = sanitizeSingleLine(text);
  if (!clean) return true;
  for (const re of SYNTHETIC_USER_MESSAGE_PATTERNS) {
    if (re.test(clean)) return true;
  }
  return false;
}

export function isNoiseSession({ title = "", firstUserMessage = "" } = {}) {
  const cleanTitle = sanitizeSingleLine(title);
  for (const re of NOISE_TITLE_PATTERNS) {
    if (cleanTitle && re.test(cleanTitle)) return true;
  }
  const cleanMsg = sanitizeSingleLine(firstUserMessage);
  for (const re of NOISE_MESSAGE_PATTERNS) {
    if (cleanMsg && re.test(cleanMsg)) return true;
  }
  return false;
}

/**
 * Strip all case-insensitive variants of `<!-- agent-memory:begin -->` and
 * `<!-- agent-memory:end -->` (including arbitrary internal whitespace and
 * nested marker payloads) from untrusted text.
 */
export function stripMemoryMarkers(raw) {
  let text = String(raw ?? "");
  if (!text) return "";
  let prev;
  do {
    prev = text;
    text = text.replace(MEMORY_MARKER_RE, "");
  } while (text !== prev);
  return text;
}

/**
 * Strip injected memory/system metadata wrappers from raw user/assistant turns
 * so archived messages stay clean and don't recursively index memory blocks.
 */
export function stripSystemWrappers(raw) {
  let text = String(raw ?? "");
  if (!text) return "";
  if (!text.includes("<")) return text.trim();
  // Extract inner <USER_REQUEST> when present (Antigravity format).
  const userReq = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (userReq) {
    text = userReq[1];
  }
  text = text
    .replace(/<!--\s*agent-memory\s*:\s*begin\s*-->[\s\S]*?<!--\s*agent-memory\s*:\s*end\s*-->/gi, "")
    .replace(/<recalled_memory>[\s\S]*?<\/recalled_memory>/gi, "")
    .replace(/<memory_blocks>[\s\S]*?<\/memory_blocks>/gi, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<paseo-message\b[^>]*>[\s\S]*?<\/paseo-message>/gi, "")
    .replace(/<paseo-message\b[^>]*\/?>/gi, "")
    .replace(/<context_from_earlier_conversation>[\s\S]*?<\/context_from_earlier_conversation>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "");
  return stripMemoryMarkers(text).trim();
}

/**
 * Produce FTS5-friendly text: keeps original Latin/code tokens and expands CJK runs
 * into overlapping 2-grams (plus original run) so SQLite unicode61 matches Chinese accurately.
 */
export function segmentForFts(text) {
  const clean = String(text ?? "").trim();
  if (!clean) return "";
  const extra = [];
  for (const m of clean.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length <= 2) {
      extra.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      extra.push(run.slice(i, i + 2));
    }
  }
  return extra.length > 0 ? `${clean} ${extra.join(" ")}` : clean;
}

export function isLowInformationQuery(query) {
  const clean = sanitizeSingleLine(query).toLowerCase();
  if (!clean) return true;
  if (LOW_INFO_EXACT.has(clean)) return true;
  if (clean.length <= 2 && !/[\p{Script=Han}]/u.test(clean)) return true;
  return false;
}

/**
 * Extract salient search terms (Latin identifiers + CJK runs/bigrams) for FTS5 & scoring.
 */
export function extractQueryTerms(query) {
  const clean = sanitizeSingleLine(query);
  if (!clean) return [];
  const terms = [];
  const seen = new Set();
  const add = (t) => {
    const norm = t.toLowerCase().trim();
    if (!norm || STOPWORDS.has(norm) || seen.has(norm)) return;
    seen.add(norm);
    terms.push(norm);
  };

  for (const m of clean.matchAll(LATIN_TOKEN_RE)) {
    add(m[0]);
  }
  for (const m of clean.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length <= 4) {
      add(run);
    }
    if (run.length >= 2) {
      for (let i = 0; i < run.length - 1 && terms.length < 24; i += 1) {
        add(run.slice(i, i + 2));
      }
    }
  }
  return terms.slice(0, 16);
}

export function buildSafeFtsQuery(query, { mode = "or" } = {}) {
  const terms = extractQueryTerms(query);
  if (terms.length === 0) return "";
  const escaped = terms.map((t) => `"${t.replaceAll('"', '""')}"`);
  return escaped.join(mode === "and" ? " AND " : " OR ");
}

/**
 * Idempotently upsert a `<!-- agent-memory:begin --> ... <!-- agent-memory:end -->`
 * block into a markdown file without disturbing Magpie or user-authored sections.
 */
export function upsertMarkerBlock(existingText, innerBody) {
  const trimmedBody = stripMemoryMarkers(innerBody).trim();
  const block = trimmedBody
    ? `${MARKER_BEGIN}\n${trimmedBody}\n${MARKER_END}`
    : "";

  const src = String(existingText ?? "");
  const beginMatch = MEMORY_MARKER_BEGIN_RE.exec(src);
  if (beginMatch) {
    const startIdx = beginMatch.index;
    const beginEnd = startIdx + beginMatch[0].length;
    let lastEndMatch = null;
    for (const m of src.matchAll(MEMORY_MARKER_END_RE)) {
      if (m.index >= beginEnd) {
        lastEndMatch = m;
      }
    }
    if (lastEndMatch) {
      const before = src.slice(0, startIdx).trimEnd();
      const after = src.slice(lastEndMatch.index + lastEndMatch[0].length).trimStart();
      const parts = [before, block, after].filter(Boolean);
      return parts.length > 0 ? `${parts.join("\n\n")}\n` : "";
    }
  }

  if (!block) {
    return src;
  }
  const base = src.trimEnd();
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export function extractFocusedSnippet(rawText, terms = [], maxChars = 240) {
  const clean = sanitizeSingleLine(rawText);
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;

  const lower = clean.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos < 0 || bestPos < Math.floor(maxChars * 0.35)) {
    return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
  }
  const start = Math.max(0, bestPos - Math.floor(maxChars * 0.3));
  const end = Math.min(clean.length, start + maxChars - 2);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end).trim()}${end < clean.length ? "…" : ""}`;
}

export function makeTempDir(prefix = "agent-memory-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
