/**
 * Short-lived isolated worker process for bounded read-only SQLite execution so
 * MCP queries cannot block the main Node.js event loop and can be forcibly
 * terminated (SIGKILL) on timeout even during native C++ sqlite3_step loops.
 */

import { executeReadonlySql } from "./store.mjs";

process.once("message", (payload) => {
  const { dbPath, statement, params, maxRows, maxBytes } = payload || {};
  try {
    const result = executeReadonlySql(dbPath, statement, params, {
      maxRows,
      maxBytes,
      onTempDir(dir) {
        process.send?.({ type: "tmpDir", path: dir });
      },
    });
    process.send?.({ type: "result", result }, () => process.exit(0));
  } catch (err) {
    process.send?.({ type: "error", message: err?.message || String(err) }, () => process.exit(0));
  }
});
