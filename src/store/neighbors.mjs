/**
 * Neighbor turn expansion helpers for L2 search hits.
 * Keeps expansion bounded by turn radius, character/UTF-8 byte budgets,
 * cross-hit deduplication, chronological in-session order, and privacy rules.
 */

import { sanitizeSingleLine, stripPrivateTags as stripPrivateTagBlocks, stripSystemWrappers } from "../utils.mjs";

export const DEFAULT_NEIGHBOR_TURNS = 1;
export const MAX_NEIGHBOR_TURNS = 5;
export const DEFAULT_NEIGHBOR_MAX_CHARS = 800;
export const MIN_NEIGHBOR_MAX_CHARS = 100;
export const MAX_NEIGHBOR_MAX_CHARS = 4000;
const MIN_TRUNCATED_NEIGHBOR_CHARS = 24;

export function normalizeNeighborTurns(value, { defaultWhenTrue = DEFAULT_NEIGHBOR_TURNS } = {}) {
  if (value === true) return defaultWhenTrue;
  if (value === false || value === null || value === undefined || value === "") return 0;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_NEIGHBOR_TURNS, n);
}

export function normalizeNeighborMaxChars(value, { defaultValue = DEFAULT_NEIGHBOR_MAX_CHARS } = {}) {
  if (value === null || value === undefined || value === "") return defaultValue;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n <= 0) return defaultValue;
  return Math.min(MAX_NEIGHBOR_MAX_CHARS, Math.max(MIN_NEIGHBOR_MAX_CHARS, n));
}

export function normalizeNeighborMaxBytes(value) {
  if (value === null || value === undefined || value === "" || value === false) return null;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

export function isExpandableHit(hit) {
  if (!hit || typeof hit !== "object") return false;
  if (hit.explicit === true || hit.source === "explicit") return false;
  const sid = String(hit.session_id || "");
  if (!sid || sid.startsWith("explicit:")) return false;
  if (!hit.id) return false;
  return true;
}

export function isObeliskHit(hit) {
  return String(hit?.source || "").startsWith("obelisk:");
}

export function cleanNeighborContent(rawContent, { source, role, stripPrivateTags = true } = {}) {
  const shouldStrip = stripPrivateTags !== false;
  const isObelisk = String(source || "").startsWith("obelisk:");
  if (isObelisk) {
    return stripSystemWrappers(String(rawContent ?? ""), {
      source,
      role: role || "assistant",
      stripPrivateTags: shouldStrip,
    }).trim();
  }
  const base = shouldStrip ? stripPrivateTagBlocks(String(rawContent ?? "")) : String(rawContent ?? "");
  return base.trim();
}

export function utf8ByteLength(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8");
}

function sliceByCodePoints(text, maxChars) {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Never split a UTF-16 surrogate pair
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

/**
 * Truncate text cleanly within optional character and UTF-8 byte limits
 * without splitting surrogate pairs or multi-byte UTF-8 sequences.
 */
export function truncateTextToBudget(text, maxChars, maxBytes = null) {
  const clean = String(text ?? "").trim();
  if (!clean) return "";
  const charCap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : null;
  const byteCap = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : null;

  const fits = (s) =>
    (charCap === null || s.length <= charCap) &&
    (byteCap === null || utf8ByteLength(s) <= byteCap);

  if (fits(clean)) return clean;

  const ellipsis = "…";
  const ellipsisBytes = utf8ByteLength(ellipsis);
  if ((charCap !== null && charCap <= 1) || (byteCap !== null && byteCap <= ellipsisBytes)) {
    return "";
  }

  let hi = charCap !== null ? Math.min(clean.length, charCap - 1) : clean.length;
  let lo = 0;
  let best = "";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${sliceByCodePoints(clean, mid).trimEnd()}${ellipsis}`;
    if (mid > 0 && fits(candidate)) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function normalizeTurnRow(row, { source, stripPrivateTags, relation, distance }) {
  const content = cleanNeighborContent(row.content, {
    source: row.source || source,
    role: row.role,
    stripPrivateTags,
  });
  if (!content) return null;
  return {
    id: row.id,
    turn_index: Number(row.turn_index ?? 0),
    role: row.role || "assistant",
    content,
    created_at: row.created_at,
    relation,
    distance,
  };
}

/**
 * Select neighbor turns for a single hit using distance-first interleaving,
 * cross-hit deduplication, fair-share truncation, and strict char/byte caps.
 * Returned neighbors are sorted in ascending in-session order.
 */
export function selectNeighborsWithinBudget(
  candidates,
  {
    hitId,
    source,
    maxChars = DEFAULT_NEIGHBOR_MAX_CHARS,
    maxBytes = null,
    seenIds = null,
    stripPrivateTags = true,
  } = {},
) {
  const charBudget = normalizeNeighborMaxChars(maxChars);
  const byteBudget = normalizeNeighborMaxBytes(maxBytes);
  const localSeen = new Set([hitId]);

  const normalized = [];
  for (const item of candidates || []) {
    if (!item || !item.row || !item.row.id) continue;
    const id = item.row.id;
    if (localSeen.has(id) || (seenIds && seenIds.has(id))) continue;
    const cleaned = normalizeTurnRow(item.row, {
      source,
      stripPrivateTags,
      relation: item.relation,
      distance: item.distance,
    });
    if (!cleaned) continue;
    localSeen.add(id);
    normalized.push({
      ...cleaned,
      _order: item.order ?? normalized.length,
    });
  }

  // Prefer closest neighbors first; at equal distance prefer 'after' (answer/output) then 'before'.
  normalized.sort(
    (a, b) =>
      a.distance - b.distance ||
      (a.relation === b.relation ? 0 : a.relation === "after" ? -1 : 1) ||
      a._order - b._order,
  );

  let remainingChars = charBudget;
  let remainingBytes = byteBudget;
  const accepted = [];

  for (let i = 0; i < normalized.length; i += 1) {
    if (remainingChars < MIN_TRUNCATED_NEIGHBOR_CHARS) break;
    if (remainingBytes !== null && remainingBytes < MIN_TRUNCATED_NEIGHBOR_CHARS) break;

    const item = normalized[i];
    const remainingSlots = normalized.length - i;
    const rawLen = item.content.length;
    const rawBytes = utf8ByteLength(item.content);
    const fitsFully =
      rawLen <= remainingChars && (remainingBytes === null || rawBytes <= remainingBytes);

    let finalContent = "";
    if (fitsFully) {
      finalContent = item.content;
    } else {
      const shareChars = Math.max(MIN_TRUNCATED_NEIGHBOR_CHARS, Math.floor(remainingChars / remainingSlots));
      const shareBytes =
        remainingBytes !== null
          ? Math.max(MIN_TRUNCATED_NEIGHBOR_CHARS, Math.floor(remainingBytes / remainingSlots))
          : null;
      finalContent = truncateTextToBudget(
        item.content,
        Math.min(remainingChars, shareChars),
        remainingBytes !== null ? Math.min(remainingBytes, shareBytes) : null,
      );
    }

    if (!finalContent) continue;
    const usedChars = finalContent.length;
    const usedBytes = utf8ByteLength(finalContent);
    if (usedChars > remainingChars) continue;
    if (remainingBytes !== null && usedBytes > remainingBytes) continue;

    remainingChars -= usedChars;
    if (remainingBytes !== null) remainingBytes -= usedBytes;
    if (seenIds) seenIds.add(item.id);
    accepted.push({
      id: item.id,
      turn_index: item.turn_index,
      role: item.role,
      content: finalContent,
      created_at: item.created_at,
      relation: item.relation,
      _order: item._order,
    });
  }

  // Restore strict ascending in-session chronological order:
  // all 'before' turns (oldest -> newest), then all 'after' turns (oldest -> newest).
  accepted.sort((a, b) => {
    if (a.relation !== b.relation) return a.relation === "before" ? -1 : 1;
    return a._order - b._order;
  });

  return accepted.map(({ _order, ...rest }) => rest);
}

/**
 * Format a hit together with its ordered neighbor turns for readable context display
 * or recommender snippet assembly.
 */
export function formatExpandedContext(hit, neighbors, { singleLine = false } = {}) {
  const before = (neighbors || []).filter((n) => n.relation === "before");
  const after = (neighbors || []).filter((n) => n.relation === "after");
  const fmtLine = (role, content, isHit = false) => {
    const label = role || "assistant";
    const text = singleLine ? sanitizeSingleLine(content) : String(content ?? "").trim();
    if (singleLine) {
      return isHit ? `[${label}*] ${text}` : `[${label}] ${text}`;
    }
    return isHit ? `[${label} | hit] ${text}` : `[${label}] ${text}`;
  };
  const parts = [
    ...before.map((n) => fmtLine(n.role, n.content, false)),
    fmtLine(hit.role, hit.content, true),
    ...after.map((n) => fmtLine(n.role, n.content, false)),
  ];
  return singleLine ? parts.join(" | ") : parts.join("\n");
}
