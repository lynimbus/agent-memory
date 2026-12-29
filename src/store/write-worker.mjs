/**
 * Main-thread lifecycle manager for the persistent node:worker_threads write worker.
 * Starts lazily on first explicit mutation call, unrefs when idle so it never keeps the
 * event loop alive unnecessarily, rejects only in-flight requests on unexpected exit,
 * and auto-restarts on subsequent calls.
 */

import path from "node:path";
import { Worker } from "node:worker_threads";

const WRITE_WORKER_PATH = path.resolve(import.meta.dirname, "../write-worker.mjs");
const SHUTDOWN_GRACE_MS = 1000;

let activeWorker = null;
let nextRequestId = 1;
let exitHookRegistered = false;

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    const current = activeWorker;
    activeWorker = null;
    if (current && !current.closed) {
      current.shuttingDown = true;
      try {
        current.worker.postMessage({ type: "shutdown" });
      } catch {}
    }
  });
}

function rejectAllPending(state, err) {
  if (state.pending.size === 0) return;
  const entries = [...state.pending.values()];
  state.pending.clear();
  for (const entry of entries) {
    entry.reject(err);
  }
}

function spawnWriteWorker() {
  registerExitHook();
  const worker = new Worker(WRITE_WORKER_PATH);
  const state = {
    worker,
    pending: new Map(),
    shuttingDown: false,
    closed: false,
  };

  worker.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    const entry = state.pending.get(msg.id);
    if (!entry) return;
    state.pending.delete(msg.id);
    if (state.pending.size === 0 && !state.closed) {
      worker.unref();
    }
    if (msg.type === "result") {
      entry.resolve(msg.result);
    } else {
      entry.reject(new Error(msg.message || "Write worker mutation failed"));
    }
  });

  worker.on("error", (err) => {
    state.closed = true;
    if (activeWorker === state) activeWorker = null;
    const wrapped = err instanceof Error ? err : new Error(String(err));
    rejectAllPending(state, new Error(`Write worker error: ${wrapped.message}`));
  });

  worker.on("exit", (code) => {
    state.closed = true;
    if (activeWorker === state) activeWorker = null;
    if (state.pending.size > 0) {
      const message = state.shuttingDown
        ? "Write worker shut down"
        : `Write worker exited unexpectedly (code=${code})`;
      rejectAllPending(state, new Error(message));
    }
  });

  worker.unref();
  activeWorker = state;
  return state;
}

function ensureWriteWorker() {
  if (activeWorker && !activeWorker.closed && !activeWorker.shuttingDown) {
    return activeWorker;
  }
  return spawnWriteWorker();
}

export function runWriteInWorker(op, cfg, opts = {}) {
  const state = ensureWriteWorker();
  const id = nextRequestId++;

  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    state.worker.ref();
    try {
      state.worker.postMessage({
        type: "request",
        id,
        op,
        cfg,
        opts,
      });
    } catch (err) {
      state.pending.delete(id);
      if (state.pending.size === 0 && !state.closed) {
        state.worker.unref();
      }
      reject(err);
    }
  });
}

export function getWriteWorkerThreadId() {
  return activeWorker && !activeWorker.closed && !activeWorker.shuttingDown
    ? activeWorker.worker.threadId
    : null;
}

export function shutdownWriteWorker() {
  const state = activeWorker;
  activeWorker = null;
  if (!state || state.closed) return Promise.resolve();
  state.shuttingDown = true;
  rejectAllPending(state, new Error("Write worker shut down"));
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(forceTimer);
      resolve();
    };
    state.worker.once("exit", finish);
    const forceTimer = setTimeout(() => {
      state.worker.terminate().finally(finish);
    }, SHUTDOWN_GRACE_MS);
    forceTimer.unref();
    try {
      state.worker.ref();
      state.worker.postMessage({ type: "shutdown" });
    } catch {
      state.worker.terminate().finally(finish);
    }
  });
}

export function terminateWriteWorker() {
  const state = activeWorker;
  if (!state || state.closed) return Promise.resolve();
  return state.worker.terminate().then(() => {});
}
