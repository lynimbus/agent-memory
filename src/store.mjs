/**
 * L2 Lossless Archive Store facade.
 * Re-exports local SQLite archive primitives and federated store API.
 */

export {
  getMeta,
  ingestBatch,
  openArchiveDb,
  setMeta,
  withArchiveDb,
  withReadonlyDb,
} from "./store/sqlite.mjs";
export { createStoreApi } from "./store/index.mjs";
