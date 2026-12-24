/**
 * Main-thread lifecycle manager for the persistent node:worker_threads read worker.
 * Starts lazily on first async read call, unrefs when idle so it never keeps the
 * event loop alive unnecessarily, rejects only in-flight requests on unexpected exit,
 * and auto-restarts on subsequent calls.
 */

import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const READ_WORKER_PATH = fileURLToPath(new URL("../read-worker.mjs", import.meta.url));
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

function spawnReadWorker() {
  registerExitHook();
  const worker = new Worker(READ_WORKER_PATH);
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
      if (Array.isArray(msg.warnings) && typeof entry.onWarning === "function") {
        for (const warning of msg.warnings) {
          entry.onWarning(warning);
        }
      }
      entry.resolve(msg.result);
    } else {
      entry.reject(new Error(msg.message || "Read worker query failed"));
    }
  });

  worker.on("error", (err) => {
    state.closed = true;
    if (activeWorker === state) activeWorker = null;
    const wrapped = err instanceof Error ? err : new Error(String(err));
    rejectAllPending(state, new Error(`Read worker error: ${wrapped.message}`));
  });

  worker.on("exit", (code) => {
    state.closed = true;
    if (activeWorker === state) activeWorker = null;
    if (state.pending.size > 0) {
      const message = state.shuttingDown
        ? "Read worker shut down"
        : `Read worker exited unexpectedly (code=${code})`;
      rejectAllPending(state, new Error(message));
    }
  });

  worker.unref();
  activeWorker = state;
  return state;
}

function ensureReadWorker() {
  if (activeWorker && !activeWorker.closed && !activeWorker.shuttingDown) {
    return activeWorker;
  }
  return spawnReadWorker();
}

function sanitizeWorkerOpts(op, opts) {
  if (!opts || typeof opts !== "object") {
    return { cleanOpts: opts ?? {}, callOnWarning: null };
  }
  if (op === "turns") {
    const rawTurnOpts = opts.turnOpts;
    if (rawTurnOpts && typeof rawTurnOpts === "object" && "onWarning" in rawTurnOpts) {
      const { onWarning: callOnWarning, ...restTurnOpts } = rawTurnOpts;
      return {
        cleanOpts: { ...opts, turnOpts: restTurnOpts },
        callOnWarning: typeof callOnWarning === "function" ? callOnWarning : null,
      };
    }
    return { cleanOpts: opts, callOnWarning: null };
  }
  if ("onWarning" in opts) {
    const { onWarning: callOnWarning, ...restOpts } = opts;
    return {
      cleanOpts: restOpts,
      callOnWarning: typeof callOnWarning === "function" ? callOnWarning : null,
    };
  }
  return { cleanOpts: opts, callOnWarning: null };
}

export function runReadInWorker(op, ctx, opts = {}) {
  const state = ensureReadWorker();
  const id = nextRequestId++;
  const { cleanOpts, callOnWarning } = sanitizeWorkerOpts(op, opts);
  const ctxOnWarning = typeof ctx?.onWarning === "function" ? ctx.onWarning : null;
  const onWarning =
    ctxOnWarning && callOnWarning
      ? (msg) => {
          ctxOnWarning(msg);
          callOnWarning(msg);
        }
      : callOnWarning || ctxOnWarning;

  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject, onWarning });
    state.worker.ref();
    try {
      state.worker.postMessage({
        type: "request",
        id,
        op,
        ctx: {
          archiveDbPath: ctx.archiveDbPath ?? null,
          obeliskPath: ctx.obeliskPath ?? null,
          excludedProjects: Array.isArray(ctx.excludedProjects) ? ctx.excludedProjects : [],
          stripPrivateTags: ctx.stripPrivateTags !== false,
        },
        opts: cleanOpts,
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

export function getReadWorkerThreadId() {
  return activeWorker && !activeWorker.closed && !activeWorker.shuttingDown
    ? activeWorker.worker.threadId
    : null;
}

export function shutdownReadWorker() {
  const state = activeWorker;
  activeWorker = null;
  if (!state || state.closed) return Promise.resolve();
  state.shuttingDown = true;
  rejectAllPending(state, new Error("Read worker shut down"));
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

export function terminateReadWorker() {
  const state = activeWorker;
  if (!state || state.closed) return Promise.resolve();
  return state.worker.terminate().then(() => {});
}
