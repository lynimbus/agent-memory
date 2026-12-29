/**
 * Lossless L2 collectors facade for:
 *   1. Alma (~/.config/alma/chat_threads.db)
 *   2. Antigravity (~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript.jsonl)
 *   3. Claude Code (~/.claude/projects/<project>/<session>.jsonl)
 *   4. Codex CLI (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)
 *   5. Cursor (globalStorage/state.vscdb & workspaceStorage/<hash>/state.vscdb)
 * (Obelisk's SQLite DB for Pi/Claude/Codex is optionally federated read-only in store.mjs.)
 */

import { collectAlma } from "./collectors/alma.mjs";
import { collectAntigravity } from "./collectors/antigravity.mjs";
import { collectClaude } from "./collectors/claude.mjs";
import { collectCodex } from "./collectors/codex.mjs";
import { collectCursor, discoverCursorDbPaths } from "./collectors/cursor.mjs";
import { TOOL_RESULT_MAX_BYTES, formatErrorMessage, formatToolResultForL2 } from "./collectors/shared.mjs";

export {
  TOOL_RESULT_MAX_BYTES,
  collectAlma,
  collectAntigravity,
  collectClaude,
  collectCodex,
  collectCursor,
  discoverCursorDbPaths,
  formatToolResultForL2,
};

function runCollectorSafely(fn, fallbackTelemetry) {
  try {
    const res = fn();
    return {
      ok: true,
      skipped: false,
      error: null,
      ...fallbackTelemetry,
      ...res,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      error: formatErrorMessage(err, "Unknown collector error"),
      ...fallbackTelemetry,
    };
  }
}

export function collectAll(cfg, { full = false } = {}) {
  return {
    alma: runCollectorSafely(
      () => collectAlma(cfg, { full }),
      { sessionsUpserted: 0, messagesInserted: 0, parseErrors: 0, skippedRows: 0, errorSamples: [] },
    ),
    antigravity: runCollectorSafely(
      () => collectAntigravity(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, errorSamples: [] },
    ),
    claude: runCollectorSafely(
      () => collectClaude(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, errorSamples: [] },
    ),
    codex: runCollectorSafely(
      () => collectCodex(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, errorSamples: [] },
    ),
    cursor: runCollectorSafely(
      () => collectCursor(cfg, { full }),
      { filesScanned: 0, sessionsUpserted: 0, messagesInserted: 0, ioErrors: 0, parseErrors: 0, skippedRows: 0, errorSamples: [] },
    ),
  };
}
