/**
 * CJK-aware FTS5 segmentation, query term extraction, and focused snippet helpers.
 */

import { sanitizeSingleLine } from "./message-clean.mjs";

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const FTS_SUBTOKEN_RE = /[\p{L}\p{N}]+/gu;
const LATIN_TOKEN_RE = /(?:[@$][a-z0-9_][a-z0-9._/+#-]{0,62}|[a-z0-9][a-z0-9._/+#-]{1,63})/gi;
const SYMBOL_TOKEN_RE = /[+#@$]/;
const TRAILING_TOKEN_PUNCT_RE = /[._/-]+$/;
const STOPWORD_REMAINDER_PUNCT_RE = /[\s,.;:!?'"()[\]{}，。！？、；：（）【】《》]+/g;

export const LOW_INFO_EXACT = new Set([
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

function normalizeLatinToken(token) {
  return token.replace(TRAILING_TOKEN_PUNCT_RE, "").toLowerCase().trim();
}

export function escapeSqlLike(value) {
  return String(value ?? "").replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function hasSymbolToken(term) {
  return SYMBOL_TOKEN_RE.test(String(term ?? ""));
}

export function hasSymbolBearingTerms(terms) {
  return Array.isArray(terms) && terms.some((t) => hasSymbolToken(t));
}

/**
 * Extract indexable alphanumeric and CJK sub-tokens mirroring SQLite FTS5 unicode61 tokenization.
 * Accepts a single term string or an iterable of terms and returns deduplicated lowercase sub-tokens.
 */
export function extractFtsSubTokens(terms) {
  const inputs = typeof terms === "string"
    ? [terms]
    : (terms && typeof terms[Symbol.iterator] === "function" ? terms : []);
  const subTokens = [];
  const seen = new Set();
  for (const raw of inputs) {
    const str = String(raw ?? "");
    if (!str) continue;
    for (const m of str.matchAll(FTS_SUBTOKEN_RE)) {
      const tok = m[0].toLowerCase();
      if (!tok || seen.has(tok)) continue;
      seen.add(tok);
      subTokens.push(tok);
    }
  }
  return subTokens;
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
  return false;
}

/**
 * Render a standalone TypeScript snippet defining `LOW_INFO_EXACT` and
 * `isLowInformationQuery` for install-time injection into the Pi extension.
 */
export function renderStandalonePromptFilter() {
  const entries = JSON.stringify([...LOW_INFO_EXACT]);
  return [
    `const LOW_INFO_EXACT = new Set(${entries});`,
    "",
    "function isLowInformationQuery(query: string): boolean {",
    '  const clean = String(query ?? "").replace(/\\s+/g, " ").trim().toLowerCase();',
    "  if (!clean) return true;",
    "  if (LOW_INFO_EXACT.has(clean)) return true;",
    "  return false;",
    "}",
  ].join("\n");
}

/**
 * Extract salient search terms (Latin identifiers, symbol-bearing tokens + CJK runs/bigrams) for FTS5 & scoring.
 */
export function extractQueryTerms(query, { includeCjkBigrams = true } = {}) {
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
    const norm = normalizeLatinToken(m[0]);
    if (norm.length >= 2) {
      add(norm);
    }
  }
  for (const m of clean.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (!includeCjkBigrams) {
      add(run);
      continue;
    }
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

/**
 * Returns true when a non-empty query consists exclusively of stopwords (and basic punctuation)
 * with no surviving search terms or technical symbols.
 */
export function isStopwordOnlyQuery(query) {
  const clean = sanitizeSingleLine(query);
  if (!clean) return false;
  if (extractQueryTerms(clean).length > 0) return false;

  let sawRawToken = false;
  for (const m of clean.matchAll(LATIN_TOKEN_RE)) {
    const norm = normalizeLatinToken(m[0]);
    if (norm.length >= 2) {
      sawRawToken = true;
      if (!STOPWORDS.has(norm)) return false;
    }
  }
  for (const m of clean.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    sawRawToken = true;
    if (!STOPWORDS.has(run)) return false;
  }
  if (!sawRawToken) return false;

  const remainder = clean
    .replace(LATIN_TOKEN_RE, " ")
    .replace(CJK_RUN_RE, " ")
    .replace(STOPWORD_REMAINDER_PUNCT_RE, "");
  return remainder.length === 0;
}

export function formatFtsTerms(terms, mode = "or") {
  if (!terms || terms.length === 0) return "";
  const escaped = terms.map((t) => `"${t.replaceAll('"', '""')}"`);
  return escaped.join(mode === "and" ? " AND " : " OR ");
}

export function buildSafeFtsQuery(query, { mode = "or", includeCjkBigrams = true } = {}) {
  const terms = extractQueryTerms(query, { includeCjkBigrams });
  return formatFtsTerms(terms, mode);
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
