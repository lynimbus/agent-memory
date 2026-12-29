/**
 * Session normalization and message/noise cleaning utilities.
 */

import { redactSecrets } from "./redact.mjs";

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

const DISPATCH_TEMPLATE_MESSAGE_PATTERNS = [
  /^任务[：:]/,
  /^严格只读调研/,
  /^只读拉取并整理用户/,
  /^全盘清理/,
  /^用户(?:希望|刚刚|刚才|已确认|确认[『「"'“]|已经|看到|想了解|想找|反馈|继续|正在)/,
  /^请(?:先|按|利用|严格).{0,40}(?:严格要求|安全边界|严格防限流|严格只读)[：:]/,
  /^修改\s+~\/.*：\s*在/,
];

export function sanitizeSingleLine(text) {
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
    if (["agy", "antigravity", "antigravity-cli", "alma", "pi", "claude", "codex", "cursor"].includes(prefix)) {
      return s.slice(colonIdx + 1);
    }
  }
  return s;
}

export function isSyntheticUserMessage(text) {
  const clean = sanitizeSingleLine(text);
  if (!clean) return true;
  for (const re of SYNTHETIC_USER_MESSAGE_PATTERNS) {
    if (re.test(clean)) return true;
  }
  return false;
}

/**
 * Detect background-dispatched / sub-agent task template prompts (e.g. Alma
 * delegating instructions starting with "用户希望", "严格只读调研", "全盘清理",
 * "任务：") so Recent Conversations preserves genuine user utterances.
 */
export function isDispatchTemplateMessage(text) {
  const clean = sanitizeSingleLine(text);
  if (!clean) return false;
  for (const re of DISPATCH_TEMPLATE_MESSAGE_PATTERNS) {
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

const MEMORY_MARKER_RE = /<!--\s*agent-memory\s*:\s*(?:begin|end)\s*-->/gi;
const MEMORY_MARKER_PRECHECK_RE = /<!--\s*agent-memory\s*:/i;
const PRIVATE_TAG_PRECHECK_RE = /<\/?private/i;
const SYSTEM_WRAPPER_PRECHECK_RE =
  /<(?:user_request>|\/?private|recalled_memory>|memory_blocks>|system-reminder>|paseo-message\b|context_from_earlier_conversation>|additional_metadata>|user_settings_change>|system_message>|!--\s*agent-memory\s*:)/i;

/**
 * Strip all case-insensitive variants of `<!-- agent-memory:begin -->` and
 * `<!-- agent-memory:end -->` (including arbitrary internal whitespace and
 * nested marker payloads) from untrusted text.
 */
export function stripMemoryMarkers(raw) {
  let text = String(raw ?? "");
  if (!text) return "";
  if (!text.includes("<!--") || !MEMORY_MARKER_PRECHECK_RE.test(text)) return text;
  let prev;
  do {
    prev = text;
    text = text.replace(MEMORY_MARKER_RE, "");
  } while (text !== prev);
  return text;
}

function isPrivateTagBoundary(ch) {
  return ch === ">" || ch === "/" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * Strip case-insensitive `<private>...</private>` blocks (including multiline,
 * nested, multiple, and unclosed blocks) in strict O(n) linear time without
 * regex backtracking. Unclosed `<private>` blocks redact through end-of-string.
 */
export function stripPrivateTags(raw) {
  const text = String(raw ?? "");
  if (!text || !text.includes("<") || !PRIVATE_TAG_PRECHECK_RE.test(text)) return text;

  const lower = text.toLowerCase();
  const len = text.length;
  const out = [];
  let depth = 0;
  let lastEmit = 0;
  let pos = 0;

  while (pos < len) {
    const lt = lower.indexOf("<", pos);
    if (lt === -1) break;

    let isClose = false;
    let nameEnd = -1;
    if (lower.startsWith("<private", lt)) {
      nameEnd = lt + 8;
    } else if (lower.startsWith("</private", lt)) {
      isClose = true;
      nameEnd = lt + 9;
    } else {
      pos = lt + 1;
      continue;
    }

    if (nameEnd >= len || !isPrivateTagBoundary(lower[nameEnd])) {
      pos = lt + 1;
      continue;
    }

    const gt = lower.indexOf(">", nameEnd);
    if (gt === -1) {
      // No closing '>' remains in the string; no further valid tags can exist.
      break;
    }

    if (isClose) {
      // Closing tag must only have whitespace before '>'.
      if (lower.slice(nameEnd, gt).trim() !== "") {
        pos = lt + 1;
        continue;
      }
      if (depth > 0) {
        depth -= 1;
        if (depth === 0) {
          lastEmit = gt + 1;
        }
      } else {
        // Strip stray unmatched </private> tag while keeping surrounding text.
        out.push(text.slice(lastEmit, lt));
        lastEmit = gt + 1;
      }
      pos = gt + 1;
      continue;
    }

    // Check for self-closing <private/> or <private .../>
    let k = gt - 1;
    while (k >= nameEnd && (lower[k] === " " || lower[k] === "\t" || lower[k] === "\n" || lower[k] === "\r" || lower[k] === "\f")) {
      k -= 1;
    }
    const isSelfClosing = k >= nameEnd && lower[k] === "/";

    if (isSelfClosing) {
      if (depth === 0) {
        out.push(text.slice(lastEmit, lt));
        lastEmit = gt + 1;
      }
      pos = gt + 1;
      continue;
    }

    if (depth === 0) {
      out.push(text.slice(lastEmit, lt));
    }
    depth += 1;
    pos = gt + 1;
  }

  if (depth === 0) {
    out.push(text.slice(lastEmit));
  }
  return out.join("");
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
  const shouldStripPrivate = options?.stripPrivateTags !== false;
  const autoRedact = options?.autoRedact;
  let text = String(raw ?? "");
  if (!text) return "";
  if (text.includes("<") && SYSTEM_WRAPPER_PRECHECK_RE.test(text)) {
    // Extract inner <USER_REQUEST> when enabled (Antigravity user input format).
    if (shouldExtractUserRequest(options)) {
      const userReq = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
      if (userReq) {
        text = userReq[1];
      }
    }
    if (shouldStripPrivate) {
      text = stripPrivateTags(text);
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
    text = stripMemoryMarkers(text);
  }
  return redactSecrets(text, autoRedact).trim();
}
