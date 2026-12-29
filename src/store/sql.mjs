/**
 * Compatibility facade re-exporting read-only SQL validation, bounded synchronous
 * execution, and main-thread isolated SQL worker client helpers.
 */

export {
  getSqlWorkerPid,
  runSqlInWorker,
  setSqlWorkerIdleTimeoutMs,
  shutdownSqlWorker,
} from "./sql-client.mjs";
export { executeReadonlySql } from "./sql-exec.mjs";
export { SQL_LIMITS, validateReadonlySql } from "./sql-guard.mjs";
