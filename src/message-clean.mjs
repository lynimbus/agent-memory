/**
 * Session normalization and message/noise cleaning utilities.
 */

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

function normalizeSingleLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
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

export function isSyntheticUserMessage(text) {
  const clean = normalizeSingleLine(text);
  if (!clean) return true;
  for (const re of SYNTHETIC_USER_MESSAGE_PATTERNS) {
    if (re.test(clean)) return true;
  }
  return false;
}

export function isNoiseSession({ title = "", firstUserMessage = "" } = {}) {
  const cleanTitle = normalizeSingleLine(title);
  for (const re of NOISE_TITLE_PATTERNS) {
    if (cleanTitle && re.test(cleanTitle)) return true;
  }
  const cleanMsg = normalizeSingleLine(firstUserMessage);
  for (const re of NOISE_MESSAGE_PATTERNS) {
    if (cleanMsg && re.test(cleanMsg)) return true;
  }
  return false;
}

const MEMORY_MARKER_RE = /<!--\s*agent-memory\s*:\s*(?:begin|end)\s*-->/gi;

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

function shouldExtractUserRequest(options) {
  if (!options || typeof options !== "object") return true;
  if (typeof options.extractUserRequest === "boolean") return options.extractUserRequest;
  if ("source" in options || "role" in options) {
    return options.source === "antigravity" && options.role === "user";
  }
  return true;
}

/**
 * Strip injected memory/system metadata wrappers from raw user/assistant turns
 * so archived messages stay clean and don't recursively index memory blocks.
 *
 * When `options` includes `{ source, role }` or `{ extractUserRequest }`,
 * `<USER_REQUEST>` extraction is scoped to Antigravity user inputs (`source === "antigravity"`
 * and `role === "user"`) unless overridden by `extractUserRequest`.
 */
export function stripSystemWrappers(raw, options) {
  let text = String(raw ?? "");
  if (!text) return "";
  if (!text.includes("<")) return text.trim();
  // Extract inner <USER_REQUEST> when enabled (Antigravity user input format).
  if (shouldExtractUserRequest(options)) {
    const userReq = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
    if (userReq) {
      text = userReq[1];
    }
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
