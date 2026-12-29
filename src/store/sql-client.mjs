/**
 * Main-thread lifecycle manager for the persistent isolated SQL IPC worker process.
 */

import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SQL_WORKER_PATH = path.resolve(import.meta.dirname, "../sql-worker.mjs");
const SQL_WORKER_IDLE_MS_DEFAULT = 30_000;

let sqlWorker = null;
let activeRequest = null;
const requestQueue = [];
let nextRequestId = 1;
let idleTimer = null;
let idleTimeoutMs = SQL_WORKER_IDLE_MS_DEFAULT;
let exitHookRegistered = false;

function cleanupTmpDir(dirPath) {
  if (!dirPath) return;
  try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch {}
}

function clearIdleTimer() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

function terminateIdleWorker(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    if (child.connected) {
      child.send({ type: "shutdown" }, () => {
        try { if (child.connected) child.disconnect(); } catch {}
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try { child.kill("SIGTERM"); } catch {}
  }
}

function refWorker(child) {
  child.ref();
  child.channel?.ref?.();
}

function unrefWorker(child) {
  child.unref();
  child.channel?.unref?.();
}

function scheduleIdleShutdown() {
  clearIdleTimer();
  if (!sqlWorker || activeRequest || requestQueue.length > 0) return;
  unrefWorker(sqlWorker);
  if (idleTimeoutMs <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeRequest || requestQueue.length > 0 || !sqlWorker) return;
    const idleChild = sqlWorker;
    sqlWorker = null;
    terminateIdleWorker(idleChild);
  }, idleTimeoutMs);
  idleTimer.unref();
}

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    clearIdleTimer();
    const child = sqlWorker;
    sqlWorker = null;
    if (child && !child.killed && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch {}
    }
  });
}

function abortActiveWorker(child, current, err) {
  if (sqlWorker === child) {
    sqlWorker = null;
    clearIdleTimer();
  }
  try { child.kill("SIGKILL"); } catch {}
  if (current && !current.settled) {
    current.settled = true;
    clearTimeout(current.timer);
    if (activeRequest === current) activeRequest = null;
    cleanupTmpDir(current.tmpDir);
    current.tmpDir = null;
    current.reject(err);
  }
  pumpQueue();
}

function spawnSqlWorker() {
  registerExitHook();
  const child = fork(SQL_WORKER_PATH, [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: [],
  });
  let childTmpDir = null;

  const cleanupChildTmpDir = () => {
    if (!childTmpDir) return;
    cleanupTmpDir(childTmpDir);
    childTmpDir = null;
  };

  child.on("message", (msg) => {
    if (sqlWorker !== child || !msg || typeof msg !== "object") return;
    const current = activeRequest;
    if (!current || current.settled || msg.id !== current.id) return;

    if (msg.type === "tmpDir") {
      childTmpDir = msg.path;
      current.tmpDir = msg.path;
      return;
    }

    if (msg.type === "result" || msg.type === "error") {
      childTmpDir = null;
      current.settled = true;
      clearTimeout(current.timer);
      activeRequest = null;
      if (msg.type === "result") {
        current.resolve(msg.result);
      } else {
        current.reject(new Error(msg.message || "SQL query failed"));
      }
      pumpQueue();
    }
  });

  child.on("error", (err) => {
    cleanupChildTmpDir();
    if (sqlWorker !== child) return;
    abortActiveWorker(child, activeRequest, err);
  });

  child.on("exit", (code, signal) => {
    cleanupChildTmpDir();
    if (sqlWorker !== child) return;
    sqlWorker = null;
    clearIdleTimer();
    const current = activeRequest;
    if (current && !current.settled) {
      current.settled = true;
      clearTimeout(current.timer);
      activeRequest = null;
      cleanupTmpDir(current.tmpDir);
      current.tmpDir = null;
      current.reject(new Error(`SQL worker exited unexpectedly (code=${code}, signal=${signal})`));
    }
    pumpQueue();
  });

  sqlWorker = child;
  return child;
}

function ensureSqlWorker() {
  if (sqlWorker && sqlWorker.connected && !sqlWorker.killed && sqlWorker.exitCode === null) {
    return sqlWorker;
  }
  if (sqlWorker) {
    const stale = sqlWorker;
    sqlWorker = null;
    try { stale.kill("SIGKILL"); } catch {}
  }
  return spawnSqlWorker();
}

function pumpQueue() {
  if (activeRequest) return;
  if (requestQueue.length === 0) {
    scheduleIdleShutdown();
    return;
  }

  clearIdleTimer();
  const next = requestQueue.shift();
  const child = ensureSqlWorker();
  refWorker(child);

  const current = {
    id: next.id,
    req: next.req,
    resolve: next.resolve,
    reject: next.reject,
    tmpDir: null,
    settled: false,
    timer: null,
  };
  activeRequest = current;

  current.timer = setTimeout(() => {
    if (current.settled) return;
    abortActiveWorker(child, current, new Error(`SQL query timed out after ${current.req.timeoutMs}ms`));
  }, current.req.timeoutMs);

  const { dbPath, statement, params, maxRows, maxBytes } = current.req;
  try {
    child.send({ type: "query", id: current.id, dbPath, statement, params, maxRows, maxBytes }, (err) => {
      if (err && !current.settled) {
        abortActiveWorker(child, current, err);
      }
    });
  } catch (err) {
    if (!current.settled) {
      abortActiveWorker(child, current, err);
    }
  }
}

export function getSqlWorkerPid() {
  return sqlWorker && !sqlWorker.killed && sqlWorker.exitCode === null ? sqlWorker.pid : null;
}

export function setSqlWorkerIdleTimeoutMs(ms) {
  idleTimeoutMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : SQL_WORKER_IDLE_MS_DEFAULT;
  if (sqlWorker && !activeRequest && requestQueue.length === 0) {
    scheduleIdleShutdown();
  }
}

export function shutdownSqlWorker() {
  clearIdleTimer();
  const child = sqlWorker;
  sqlWorker = null;
  if (!child) return;
  if (activeRequest && !activeRequest.settled) {
    abortActiveWorker(child, activeRequest, new Error("SQL worker shut down"));
    return;
  }
  terminateIdleWorker(child);
}

export function runSqlInWorker({ dbPath, statement, params, maxRows, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    requestQueue.push({
      id: nextRequestId++,
      req: { dbPath, statement, params, maxRows, maxBytes, timeoutMs },
      resolve,
      reject,
    });
    pumpQueue();
  });
}
