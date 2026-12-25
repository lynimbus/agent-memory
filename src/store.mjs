/**
 * L2 Lossless Archive Store (SQLite + FTS5 via Node 22+ built-in node:sqlite).
 * Thin facade preserving all store exports across sqlite, obelisk, sql, and index submodules.
 */

export { createStoreApi } from "./store/index.mjs";
export { buildObeliskFtsSearchSql } from "./store/obelisk.mjs";
export { SQL_LIMITS, executeReadonlySql, validateReadonlySql } from "./store/sql.mjs";
export {
  buildLocalFtsSearchSql,
  editExplicitMemory,
  forgetExplicitMemory,
  getMeta,
  ingestBatch,
  listExplicitMemories,
  listRecentForgottenMemories,
  openArchiveDb,
  restoreExplicitMemory,
  saveExplicitMemory,
  searchExplicitMemoriesDb,
  setMeta,
  withArchiveDb,
  withReadonlyDb,
} from "./store/sqlite.mjs";
