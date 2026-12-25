/**
 * Persistent isolated IPC worker process for bounded read-only SQLite execution so
 * MCP queries cannot block the main Node.js event loop, can be forcibly terminated
 * (SIGKILL) on timeout even during native C++ sqlite3_step loops, and avoid per-call
 * child process startup overhead.
 */

import { executeReadonlySql } from "./store/sql.mjs";

function sendSafe(msg) {
  if (!process.connected || typeof process.send !== "function") return;
  try {
    process.send(msg);
  } catch {
    // Parent disconnected while replying; exit cleanly via disconnect handler.
  }
}

process.on("disconnect", () => {
  process.exit(0);
});

process.on("message", (payload) => {
  if (!payload || typeof payload !== "object") return;
  if (payload.type === "shutdown") {
    process.exit(0);
    return;
  }

  const { id, dbPath, statement, params, maxRows, maxBytes, excludedProjects, stripPrivateTags } = payload;
  try {
    const result = executeReadonlySql(dbPath, statement, params, {
      maxRows,
      maxBytes,
      excludedProjects,
      stripPrivateTags,
      onTempDir(dir) {
        sendSafe({ type: "tmpDir", id, path: dir });
      },
    });
    sendSafe({ type: "result", id, result });
  } catch (err) {
    sendSafe({ type: "error", id, message: err?.message || String(err) });
  }
});
