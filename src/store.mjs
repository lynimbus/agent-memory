/**
 * L2 Lossless Archive Store (SQLite + FTS5 via Node 22+ built-in node:sqlite).
 * Thin facade preserving all store exports across sqlite, obelisk, sql, and index submodules.
 */

export { createStoreApi } from "./store/index.mjs";
export { buildObeliskFtsSearchSql } from "./store/obelisk.mjs";
export { SQL_LIMITS, executeReadonlySql } from "./store/sql.mjs";
export {
  buildLocalFtsSearchSql,
  editExplicitMemory,
  forgetExplicitMemory,
  getCollectorDirStates,
  getCollectorFileKeySet,
  getCollectorFileStates,
  getMeta,
  getRecentCollectorFileKeys,
  ingestBatch,
  listExplicitMemories,
  listRecentForgottenMemories,
  openArchiveDb,
  rebuildArchiveFts,
  restoreExplicitMemory,
  saveCollectorState,
  saveExplicitMemory,
  searchExplicitMemoriesDb,
  setMeta,
  upsertCollectorStateInTx,
  withArchiveDb,
  withReadonlyDb,
} from "./store/sqlite.mjs";
