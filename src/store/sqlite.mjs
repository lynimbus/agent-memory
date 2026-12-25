/**
 * Backwards-compatible facade for the local SQLite store.
 * Re-exports all 27 public symbols across focused submodules:
 * - `./schema.mjs`: connection lifecycle, snapshot read-only open, schema, migrations, metadata, and ingestion.
 * - `./archive-search.mjs`: FTS5/literal archive search, overview, session queries, message windows, and turn slicing.
 * - `./explicit.mjs`: explicit (pinned) memory CRUD, soft-deletion, and search.
 * - `./query-helpers.mjs`: backend-agnostic SQLite query and fallback helpers.
 */

export {
  getMeta,
  ingestBatch,
  openArchiveDb,
  openSnapshotDb,
  setMeta,
  withArchiveDb,
  withReadonlyDb,
} from "./schema.mjs";

export {
  LITERAL_FALLBACK_SCAN_LIMIT,
  buildLiteralMatchClause,
  ftsReachedCandidateCap,
  mergeFtsPhaseRows,
} from "./query-helpers.mjs";

export {
  buildLocalFtsSearchSql,
  queryLocalOverview,
  queryLocalRecentMessages,
  queryLocalSessions,
  queryLocalSessionsDb,
  queryLocalTurns,
  queryLocalTurnsDb,
  queryLocalUserConversations,
  queryLocalUserMessagesForSessions,
  queryLocalUserSessionMetadata,
  searchLocalDb,
} from "./archive-search.mjs";

export {
  forgetExplicitMemory,
  listExplicitMemories,
  listRecentForgottenMemories,
  saveExplicitMemory,
  searchExplicitMemoriesDb,
} from "./explicit.mjs";
