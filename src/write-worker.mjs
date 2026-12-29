/**
 * Persistent background worker thread for explicit MCP memory mutations
 * (`memory_save`, `memory_edit`, `memory_forget` non-dry-run, `memory_restore`).
 *
 * Runs `withLock`, `openArchiveDb`, SQLite writes, and `injectTargets` off the
 * MCP main event loop while preserving exact cross-process locking semantics.
 */

import { parentPort } from "node:worker_threads";

import {
  editExplicitMemoryAndRefresh,
  forgetExplicitMemoryAndRefresh,
  restoreExplicitMemoryAndRefresh,
  saveExplicitMemoryAndRefresh,
} from "./explicit.mjs";

async function handleWriteRequest(op, cfg, opts = {}) {
  switch (op) {
    case "saveExplicit":
      return await saveExplicitMemoryAndRefresh(cfg, opts);
    case "editExplicit":
      return await editExplicitMemoryAndRefresh(cfg, opts);
    case "forgetExplicit":
      return await forgetExplicitMemoryAndRefresh(cfg, { ...opts, dryRun: false });
    case "restoreExplicit":
      return await restoreExplicitMemoryAndRefresh(cfg, opts);
    default:
      throw new Error(`Unknown write worker operation: ${op}`);
  }
}

let queue = Promise.resolve();

if (parentPort) {
  parentPort.on("message", (payload) => {
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "shutdown") {
      parentPort.close();
      return;
    }
    if (payload.type !== "request") return;

    const { id, op, cfg, opts } = payload;
    queue = queue.then(async () => {
      try {
        const result = await handleWriteRequest(op, cfg, opts);
        parentPort.postMessage({ type: "result", id, result });
      } catch (err) {
        parentPort.postMessage({ type: "error", id, message: err?.message || String(err) });
      }
    });
  });
}
