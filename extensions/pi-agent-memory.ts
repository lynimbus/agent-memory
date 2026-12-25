// Managed by agent-memory (side-model recommender for Pi).
// Injects 0..3 high-relevance historical snippets into `systemPromptOptions.sections["recalled_memory"]`
// before each user turn, preserving Pi's KV prompt cache and never blocking on failure.
//
// Single-file deployment constraint:
// - `src/targets.mjs` (`installTargetIntegrations`) installs this extension by copying this file
//   verbatim to `<pi.dir>/extensions/agent-memory.ts` and replacing install-time placeholders:
//   `__AGENT_MEMORY_CLI__`, `__AGENT_MEMORY_MCP__`, and `__AGENT_MEMORY_PI_TIMEOUT_MS__`
//   (this file currently consumes `__AGENT_MEMORY_MCP__` and `__AGENT_MEMORY_PI_TIMEOUT_MS__`).
// - Keep zero local relative imports (Node built-in modules only) so no bundler/build step is needed.
// - `LOW_INFO_EXACT` and `isLowInformationQuery` are intentionally duplicated here from
//   `src/text-search.mjs` because the installed file cannot import repository modules at runtime;
//   keep both copies in sync when updating low-information query filtering.

import { spawn, type ChildProcessByStdio } from "node:child_process";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";

const MCP_BIN = "__AGENT_MEMORY_MCP__";
const UNREPLACED_MCP_PLACEHOLDER = "__AGENT_MEMORY_" + "MCP__";
const DEFAULT_REQUEST_TIMEOUT_MS = 7000;
const CONFIGURED_TIMEOUT_MS = Number("__AGENT_MEMORY_PI_TIMEOUT_MS__");
const REQUEST_TIMEOUT_MS =
  Number.isFinite(CONFIGURED_TIMEOUT_MS) && CONFIGURED_TIMEOUT_MS > 0
    ? CONFIGURED_TIMEOUT_MS
    : DEFAULT_REQUEST_TIMEOUT_MS;

const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_BASE_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_COOLDOWN_MS = 300_000;
const DEFAULT_STDERR_MAX_BYTES = 4096;
const DEFAULT_STDERR_MAX_LINES = 20;
const STDERR_EXCERPT_MAX_CHARS = 240;
const FATAL_SPAWN_ERROR_CODES = new Set(["ENOENT", "EACCES", "EISDIR", "ENOEXEC"]);

const LOW_INFO_EXACT = new Set([
  "hi", "hello", "hey", "ok", "okay", "yes", "no", "thanks", "thx", "ty", "good", "nice", "cool",
  "继续", "好的", "好", "嗯", "嗯嗯", "谢谢", "收到", "明白", "可以", "行", "开始", "确认", "是的", "对",
]);

function isLowInformationQuery(query: string): boolean {
  const clean = String(query ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!clean) return true;
  if (LOW_INFO_EXACT.has(clean)) return true;
  return false;
}

function isFatalSpawnError(err: any): boolean {
  const code = err && typeof err === "object" ? err.code : null;
  return typeof code === "string" && FATAL_SPAWN_ERROR_CODES.has(code);
}

function getFatalConfigError(mcpBin: string): string | null {
  const trimmed = String(mcpBin ?? "").trim();
  if (!trimmed) {
    return "MCP binary path is empty";
  }
  if (trimmed.includes(UNREPLACED_MCP_PLACEHOLDER)) {
    return "Unreplaced MCP binary placeholder — run 'agent-memory install-targets'";
  }
  return null;
}

function trimTailUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  return buf.subarray(buf.length - maxBytes).toString("utf8").replace(/^\uFFFD+/, "");
}

function formatStderrExcerpt(raw: string, maxChars = STDERR_EXCERPT_MAX_CHARS): string {
  const lines = String(raw ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const joined = lines.join(" | ");
  if (joined.length <= maxChars) return joined;
  return `…${joined.slice(joined.length - Math.max(1, maxChars - 1))}`;
}

function createStderrBuffer({
  maxBytes = DEFAULT_STDERR_MAX_BYTES,
  maxLines = DEFAULT_STDERR_MAX_LINES,
} = {}) {
  const safeMaxBytes = Math.max(64, Math.trunc(maxBytes));
  const safeMaxLines = Math.max(1, Math.trunc(maxLines));
  const lines: string[] = [];
  const lineBytes: number[] = [];
  let totalLineBytes = 0;
  let partial = "";

  function enforceBounds() {
    let partialBytes = Buffer.byteLength(partial, "utf8");
    if (partialBytes > safeMaxBytes) {
      partial = trimTailUtf8(partial, safeMaxBytes);
      partialBytes = Buffer.byteLength(partial, "utf8");
    }
    const maxStoredLines = partial ? Math.max(0, safeMaxLines - 1) : safeMaxLines;
    while (lines.length > maxStoredLines) {
      lines.shift();
      totalLineBytes -= lineBytes.shift() ?? 0;
    }
    while (lines.length > 0 && totalLineBytes + partialBytes > safeMaxBytes) {
      lines.shift();
      totalLineBytes -= lineBytes.shift() ?? 0;
    }
  }

  function push(chunk: Buffer | string) {
    const text = (typeof chunk === "string" ? chunk : chunk.toString("utf8"))
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
    if (!text) return;

    const parts = (partial + text).split("\n");
    partial = parts.pop() ?? "";
    for (const rawLine of parts) {
      const bounded = trimTailUtf8(rawLine, safeMaxBytes);
      const bytes = Buffer.byteLength(bounded, "utf8") + 1; // include newline delimiter
      lines.push(bounded);
      lineBytes.push(bytes);
      totalLineBytes += bytes;
    }
    enforceBounds();
  }

  function getLines(): string[] {
    if (!partial) return lines.slice();
    return [...lines, partial];
  }

  function getText(): string {
    return getLines().join("\n").trim();
  }

  function clear() {
    lines.length = 0;
    lineBytes.length = 0;
    totalLineBytes = 0;
    partial = "";
  }

  return { push, getLines, getText, clear };
}

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timer: ReturnType<typeof setTimeout>;
};

type JsonRpcResponseOutcome =
  | { id: number; ok: true; result: any }
  | { id: number; ok: false; error: Error };

type McpWorkerChild = ChildProcessByStdio<Writable, Readable, Readable>;

type McpWorker = {
  callMemorySearch: (prompt: string, cwd?: string) => Promise<any>;
  closeWorker: () => void;
  getLastStderr: () => string;
  clearStderr: () => void;
};

type RecallHealthState = "idle" | "healthy" | "degraded" | "cooldown" | "fatal" | "paused";

type RecallMetadata = {
  mode: string | null;
  fallback: boolean;
  fallbackReason: string | null;
  candidateCount: number | null;
  recalledCount: number;
  skipReason: string | null;
  updatedAt: number;
};

type HealthStateInput = {
  enabled: boolean;
  fatalReason: string | null;
  cooldownUntil: number;
  lastRecall: RecallMetadata | null;
  nowMs: number;
};

type CircuitBreakerSnapshot = {
  effectiveState: RecallHealthState;
  enabled: boolean;
  fatalReason: string | null;
  cooldownUntil: number;
  consecutiveFailures: number;
  openCount: number;
  lastRecall: RecallMetadata | null;
  lastError: string | null;
  lastStderrExcerpt: string | null;
  nowMs: number;
};

type AgentMemoryExtensionOptions = {
  mcpBin?: string;
  timeoutMs?: number;
  failureThreshold?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  stderrMaxBytes?: number;
  stderrMaxLines?: number;
  now?: () => number;
};

class PendingRequestRegistry {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  private take(id: number): PendingRequest | null {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    return entry;
  }

  register(
    timeoutMs: number,
    onTimeout: (id: number) => void,
  ): { id: number; promise: Promise<any> } {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        onTimeout(id);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    return { id, promise };
  }

  settle(id: number, value: any): boolean {
    const entry = this.take(id);
    if (!entry) return false;
    entry.resolve(value);
    return true;
  }

  reject(id: number, reason: any): boolean {
    const entry = this.take(id);
    if (!entry) return false;
    entry.reject(reason);
    return true;
  }

  rejectAll(reason: Error): void {
    if (this.pending.size === 0) return;
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
  }
}

function unrefChildProcess(proc: McpWorkerChild) {
  // Do not keep the host process alive when the worker is idle between turns.
  proc.unref();
  (proc.stdin as any)?.unref?.();
  (proc.stdout as any)?.unref?.();
  (proc.stderr as any)?.unref?.();
}

function parseJsonRpcResponseLine(line: string): JsonRpcResponseOutcome | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    // Ignore malformed non-JSON lines on stdout.
    return null;
  }
  if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return null;
  if (msg.error) {
    return { id: msg.id, ok: false, error: new Error(msg.error.message || "MCP error") };
  }
  if (msg.result?.isError) {
    return { id: msg.id, ok: false, error: new Error("MCP tool error") };
  }
  return { id: msg.id, ok: true, result: msg.result };
}

function buildMemorySearchPayload(id: number, prompt: string, cwd?: string): string {
  const args: Record<string, string> = { query: prompt };
  if (cwd) args.cwd = cwd;
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "memory_search", arguments: args },
  })}\n`;
}

function attachWorkerProcessHandlers(
  proc: McpWorkerChild,
  {
    onStderrChunk,
    onResponse,
    onProcessError,
    onStdinError,
    onClose,
  }: {
    onStderrChunk: (chunk: Buffer | string) => void;
    onResponse: (outcome: JsonRpcResponseOutcome) => void;
    onProcessError: (err: any) => void;
    onStdinError: (err: any) => void;
    onClose: (code: number | null, signal: NodeJS.Signals | null) => void;
  },
): readline.Interface {
  proc.stderr.on("data", onStderrChunk);
  proc.stderr.on("error", () => {
    // Ignore stderr stream errors during shutdown.
  });

  const reader = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  reader.on("line", (line) => {
    const outcome = parseJsonRpcResponseLine(line);
    if (outcome) onResponse(outcome);
  });

  proc.on("error", onProcessError);
  proc.stdin.on("error", onStdinError);
  proc.on("close", onClose);
  return reader;
}

function createMcpWorker(
  mcpBin: string,
  timeoutMs: number,
  {
    stderrMaxBytes = DEFAULT_STDERR_MAX_BYTES,
    stderrMaxLines = DEFAULT_STDERR_MAX_LINES,
    onFatalSpawnError,
  }: {
    stderrMaxBytes?: number;
    stderrMaxLines?: number;
    onFatalSpawnError?: (err: any) => void;
  } = {},
): McpWorker {
  let child: McpWorkerChild | null = null;
  let rl: readline.Interface | null = null;
  const pendingRequests = new PendingRequestRegistry();
  const stderrBuffer = createStderrBuffer({ maxBytes: stderrMaxBytes, maxLines: stderrMaxLines });
  let lastStderr = "";

  function snapshotStderr(): string {
    const text = stderrBuffer.getText();
    if (text) lastStderr = text;
    return lastStderr;
  }

  const onProcessExit = () => {
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        // Ignore cleanup errors during process exit.
      }
    }
  };

  function resetWorker(targetChild: McpWorkerChild | null, reason: Error, { kill = false } = {}) {
    if (targetChild && child !== targetChild) return;

    snapshotStderr();

    const activeChild = child;
    const activeRl = rl;
    child = null;
    rl = null;
    process.off("exit", onProcessExit);

    if (activeRl) {
      try {
        activeRl.close();
      } catch {
        // Ignore close errors.
      }
    }

    if (kill && activeChild && activeChild.exitCode === null && !activeChild.killed) {
      try {
        activeChild.kill();
      } catch {
        // Ignore kill errors.
      }
    }

    pendingRequests.rejectAll(reason);
  }

  function ensureWorker(): McpWorkerChild {
    if (child && child.exitCode === null && !child.killed && !child.stdin.destroyed) {
      return child;
    }

    if (child) {
      resetWorker(child, new Error("MCP worker is no longer writable"), { kill: true });
    }

    stderrBuffer.clear();

    const proc = spawn(mcpBin, [], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    process.once("exit", onProcessExit);
    unrefChildProcess(proc);

    rl = attachWorkerProcessHandlers(proc, {
      onStderrChunk(chunk) {
        stderrBuffer.push(chunk);
        snapshotStderr();
      },
      onResponse(outcome) {
        if (outcome.ok) {
          pendingRequests.settle(outcome.id, outcome.result);
        } else {
          pendingRequests.reject(outcome.id, outcome.error);
        }
      },
      onProcessError(err) {
        snapshotStderr();
        if (isFatalSpawnError(err)) {
          onFatalSpawnError?.(err);
        }
        resetWorker(proc, err instanceof Error ? err : new Error(String(err)));
      },
      onStdinError(err) {
        resetWorker(proc, err instanceof Error ? err : new Error(String(err)), { kill: true });
      },
      onClose(code, signal) {
        snapshotStderr();
        resetWorker(proc, new Error(`MCP worker closed (code=${code}, signal=${signal})`));
      },
    });

    return proc;
  }

  function callMemorySearch(prompt: string, cwd?: string): Promise<any> {
    let proc: McpWorkerChild;
    try {
      proc = ensureWorker();
    } catch (err) {
      return Promise.reject(err);
    }

    const { id, promise } = pendingRequests.register(timeoutMs, (timedOutId) => {
      snapshotStderr();
      pendingRequests.reject(
        timedOutId,
        new Error(`MCP memory_search timed out after ${timeoutMs}ms`),
      );
      resetWorker(proc, new Error("MCP worker timed out"), { kill: true });
    });

    const payload = buildMemorySearchPayload(id, prompt, cwd);

    try {
      proc.stdin.write(payload, (err) => {
        if (!err) return;
        pendingRequests.reject(id, err);
        resetWorker(proc, err, { kill: true });
      });
    } catch (err) {
      pendingRequests.reject(id, err);
      resetWorker(proc, err instanceof Error ? err : new Error(String(err)), { kill: true });
    }

    return promise;
  }

  function closeWorker() {
    resetWorker(null, new Error("MCP worker reset"), { kill: true });
  }

  function getLastStderr(): string {
    return snapshotStderr();
  }

  function clearStderr() {
    stderrBuffer.clear();
    lastStderr = "";
  }

  return { callMemorySearch, closeWorker, getLastStderr, clearStderr };
}

function deriveExtensionHealthState({
  enabled,
  fatalReason,
  cooldownUntil,
  lastRecall,
  nowMs,
}: HealthStateInput): RecallHealthState {
  if (!enabled) return "paused";
  if (fatalReason) return "fatal";
  if (cooldownUntil > nowMs) return "cooldown";
  if (lastRecall) return lastRecall.fallback ? "degraded" : "healthy";
  return "idle";
}

function parseRecallResult(result: any, nowMs: number): { rendered: string; metadata: RecallMetadata } {
  const sc =
    result?.structuredContent && typeof result.structuredContent === "object"
      ? result.structuredContent
      : {};
  const rendered = typeof sc.rendered === "string" ? sc.rendered.trim() : "";
  const recalledCount = Array.isArray(sc.memories) ? sc.memories.length : rendered ? 1 : 0;
  const mode = typeof sc.mode === "string" ? sc.mode : null;
  const fallback = Boolean(sc.fallback);
  const fallbackReason =
    typeof sc.fallbackReason === "string" && sc.fallbackReason.trim()
      ? sc.fallbackReason.trim()
      : null;
  const candidateCount =
    typeof sc.candidateCount === "number" && Number.isFinite(sc.candidateCount)
      ? sc.candidateCount
      : null;
  const skipReason = typeof sc.skipReason === "string" ? sc.skipReason : null;

  return {
    rendered,
    metadata: {
      mode,
      fallback,
      fallbackReason,
      candidateCount,
      recalledCount,
      skipReason,
      updatedAt: nowMs,
    },
  };
}

class RecallCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly now: () => number;

  private enabled = true;
  private consecutiveFailures = 0;
  private openCount = 0;
  private cooldownUntil = 0;
  private fatalReason: string | null = null;
  private lastError: string | null = null;
  private lastStderrExcerpt: string | null = null;
  private warnedForStreak = false;
  private lastRecall: RecallMetadata | null = null;

  constructor({
    failureThreshold,
    baseCooldownMs,
    maxCooldownMs,
    now,
  }: {
    failureThreshold: number;
    baseCooldownMs: number;
    maxCooldownMs: number;
    now: () => number;
  }) {
    this.failureThreshold = failureThreshold;
    this.baseCooldownMs = baseCooldownMs;
    this.maxCooldownMs = maxCooldownMs;
    this.now = now;
  }

  private consumeWarning(message: string): string | null {
    if (this.warnedForStreak) return null;
    this.warnedForStreak = true;
    return message;
  }

  private captureStderr(stderrRaw: string) {
    const stderr = formatStderrExcerpt(stderrRaw);
    if (stderr) this.lastStderrExcerpt = stderr;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isFatal(): boolean {
    return this.fatalReason !== null;
  }

  isInCooldown(nowMs = this.now()): boolean {
    return this.cooldownUntil > nowMs;
  }

  getHealthState(nowMs = this.now()): RecallHealthState {
    return deriveExtensionHealthState({
      enabled: this.enabled,
      fatalReason: this.fatalReason,
      cooldownUntil: this.cooldownUntil,
      lastRecall: this.lastRecall,
      nowMs,
    });
  }

  getStatusLabel(nowMs = this.now()): string {
    const state = this.getHealthState(nowMs);
    if (state === "paused") return "memory: paused";
    if (state === "fatal") return "memory: error";
    if (state === "cooldown") return "memory: cooldown";
    if (state === "degraded") {
      return this.lastRecall && this.lastRecall.recalledCount > 0
        ? `memory: fallback (${this.lastRecall.recalledCount})`
        : "memory: fallback";
    }
    if (state === "healthy") {
      return this.lastRecall && this.lastRecall.recalledCount > 0
        ? `memory: ok (${this.lastRecall.recalledCount})`
        : "memory: ok";
    }
    return "memory: idle";
  }

  getSnapshot(nowMs = this.now()): CircuitBreakerSnapshot {
    return {
      effectiveState: this.getHealthState(nowMs),
      enabled: this.enabled,
      fatalReason: this.fatalReason,
      cooldownUntil: this.cooldownUntil,
      consecutiveFailures: this.consecutiveFailures,
      openCount: this.openCount,
      lastRecall: this.lastRecall,
      lastError: this.lastError,
      lastStderrExcerpt: this.lastStderrExcerpt,
      nowMs,
    };
  }

  setEnabled(nextEnabled: boolean): RecallHealthState {
    this.enabled = nextEnabled;
    return this.getHealthState();
  }

  toggleEnabled(): { enabled: boolean; health: RecallHealthState } {
    this.enabled = !this.enabled;
    return { enabled: this.enabled, health: this.getHealthState() };
  }

  recordFatal(reason: string, stderrRaw: string): { warningMessage: string | null } {
    this.fatalReason = reason;
    this.lastError = reason;
    this.captureStderr(stderrRaw);
    this.cooldownUntil = Number.POSITIVE_INFINITY;
    const suffix = this.lastStderrExcerpt ? ` | stderr: ${this.lastStderrExcerpt}` : "";
    return {
      warningMessage: this.consumeWarning(
        `Memory recall disabled (fatal config error): ${reason}${suffix}`,
      ),
    };
  }

  recordFailure(err: any, mcpBin: string, stderrRaw: string): { warningMessage: string | null } {
    this.captureStderr(stderrRaw);

    if (this.fatalReason) {
      const suffix = this.lastStderrExcerpt ? ` | stderr: ${this.lastStderrExcerpt}` : "";
      return {
        warningMessage: this.consumeWarning(
          `Memory recall disabled (fatal config error): ${this.fatalReason}${suffix}`,
        ),
      };
    }

    if (isFatalSpawnError(err)) {
      return this.recordFatal(`MCP executable failed to start (${err.code}): ${mcpBin}`, stderrRaw);
    }

    this.lastError = err instanceof Error ? err.message : String(err);
    this.consecutiveFailures += 1;

    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openCount += 1;
      const cooldownMs = Math.min(
        this.maxCooldownMs,
        this.baseCooldownMs * 2 ** (this.openCount - 1),
      );
      this.cooldownUntil = this.now() + cooldownMs;
      const secs = Math.max(1, Math.round(cooldownMs / 1000));
      const suffix = this.lastStderrExcerpt ? ` | stderr: ${this.lastStderrExcerpt}` : "";
      return {
        warningMessage: this.consumeWarning(
          `Memory recall paused for ${secs}s after ${this.consecutiveFailures} consecutive failures: ${this.lastError}${suffix}`,
        ),
      };
    }

    return { warningMessage: null };
  }

  recordSuccess(result: any): string {
    this.consecutiveFailures = 0;
    this.openCount = 0;
    this.cooldownUntil = 0;
    this.fatalReason = null;
    this.lastError = null;
    this.warnedForStreak = false;

    const { rendered, metadata } = parseRecallResult(result, this.now());
    this.lastRecall = metadata;
    return rendered;
  }

  reset(): void {
    this.fatalReason = null;
    this.consecutiveFailures = 0;
    this.openCount = 0;
    this.cooldownUntil = 0;
    this.warnedForStreak = false;
    this.lastError = null;
    this.lastStderrExcerpt = null;
    this.lastRecall = null;
  }
}

type UiBridge = {
  resolveUi: (ctx?: any) => any;
  updateStatus: (ui: any, label: string) => void;
  notify: (ui: any, message: string, level?: "info" | "warning" | "error") => void;
};

function createUiBridge(pi: any): UiBridge {
  let activeUi: any = pi?.ui ?? null;

  function resolveUi(ctx?: any) {
    const ui = ctx?.ui ?? activeUi ?? pi?.ui ?? null;
    if (ctx?.ui) activeUi = ctx.ui;
    return ui;
  }

  function updateStatus(ui: any, label: string) {
    if (typeof ui?.setStatus !== "function") return;
    try {
      ui.setStatus("agent-memory", label);
    } catch {
      // Never throw on host UI errors.
    }
  }

  function notify(ui: any, message: string, level: "info" | "warning" | "error" = "info") {
    if (typeof ui?.notify !== "function") return;
    try {
      ui.notify(message, level);
    } catch {
      // Never throw on host UI errors.
    }
  }

  return { resolveUi, updateStatus, notify };
}

function formatStatusReport(
  snapshot: CircuitBreakerSnapshot,
  timeoutMs: number,
  fallbackStderrRaw: string,
): string {
  const lines = [
    `Memory recall status: ${snapshot.effectiveState}`,
    `Enabled: ${snapshot.enabled ? "on" : "off"}`,
    `Timeout: ${timeoutMs}ms`,
  ];

  if (snapshot.fatalReason) {
    lines.push(`Circuit breaker: open (fatal) — ${snapshot.fatalReason}`);
  } else if (snapshot.cooldownUntil > snapshot.nowMs) {
    const remainingMs = Math.max(0, snapshot.cooldownUntil - snapshot.nowMs);
    lines.push(
      `Circuit breaker: open (cooldown ${Math.ceil(remainingMs / 1000)}s remaining, failures=${snapshot.consecutiveFailures}, trips=${snapshot.openCount})`,
    );
  } else {
    lines.push(`Circuit breaker: closed (failures=${snapshot.consecutiveFailures})`);
  }

  if (snapshot.lastRecall) {
    lines.push(
      `Last recall: mode=${snapshot.lastRecall.mode ?? "unknown"}, fallback=${snapshot.lastRecall.fallback}, candidates=${snapshot.lastRecall.candidateCount ?? "n/a"}, recalled=${snapshot.lastRecall.recalledCount}`,
    );
    if (snapshot.lastRecall.fallbackReason) {
      lines.push(`Fallback reason: ${snapshot.lastRecall.fallbackReason}`);
    }
    if (snapshot.lastRecall.skipReason) {
      lines.push(`Skip reason: ${snapshot.lastRecall.skipReason}`);
    }
  } else {
    lines.push("Last recall: none");
  }

  if (snapshot.lastError) {
    lines.push(`Last error: ${snapshot.lastError}`);
  }
  const stderrExcerpt = snapshot.lastStderrExcerpt || formatStderrExcerpt(fallbackStderrRaw);
  if (stderrExcerpt) {
    lines.push(`Stderr excerpt: ${stderrExcerpt}`);
  }
  return lines.join("\n");
}

function createMemoryRecallCommandHandler({
  breaker,
  worker,
  uiBridge,
  timeoutMs,
}: {
  breaker: RecallCircuitBreaker;
  worker: McpWorker;
  uiBridge: UiBridge;
  timeoutMs: number;
}) {
  const buildReport = () => formatStatusReport(breaker.getSnapshot(), timeoutMs, worker.getLastStderr());

  return function handleMemoryRecallCommand(args?: string, ctx?: any): string {
    const ui = uiBridge.resolveUi(ctx);
    const sub = String(args ?? "").trim().toLowerCase().split(/\s+/)[0] || "status";

    let message: string;
    if (sub === "status") {
      message = buildReport();
    } else if (sub === "on" || sub === "enable") {
      breaker.setEnabled(true);
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      message = `Memory recall enabled.\n${buildReport()}`;
    } else if (sub === "off" || sub === "disable" || sub === "pause") {
      breaker.setEnabled(false);
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      message = "Memory recall paused for this session.";
    } else if (sub === "toggle") {
      const { enabled } = breaker.toggleEnabled();
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      message = enabled ? "Memory recall enabled." : "Memory recall paused for this session.";
    } else if (sub === "reset" || sub === "retry") {
      breaker.reset();
      worker.closeWorker();
      worker.clearStderr();
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      message = "Memory recall circuit breaker reset. Next user turn will retry the MCP worker.";
    } else {
      message = "Usage: /memory-recall [status|on|off|toggle|reset|retry]";
    }

    uiBridge.notify(ui, message, "info");
    return message;
  };
}

function createBeforeAgentStartHandler({
  breaker,
  worker,
  uiBridge,
  mcpBin,
}: {
  breaker: RecallCircuitBreaker;
  worker: McpWorker;
  uiBridge: UiBridge;
  mcpBin: string;
}) {
  return async function handleBeforeAgentStart(event: any, ctx: any) {
    const sections = event?.systemPromptOptions?.sections;
    if (!sections || typeof sections !== "object") return;

    const ui = uiBridge.resolveUi(ctx);

    if (!breaker.isEnabled()) {
      delete sections.recalled_memory;
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      return;
    }

    if (
      event.messageType !== "user" ||
      typeof event.prompt !== "string" ||
      isLowInformationQuery(event.prompt)
    ) {
      delete sections.recalled_memory;
      return;
    }

    if (breaker.isFatal()) {
      delete sections.recalled_memory;
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      return;
    }

    const configErr = getFatalConfigError(mcpBin);
    if (configErr) {
      delete sections.recalled_memory;
      const { warningMessage } = breaker.recordFatal(configErr, worker.getLastStderr());
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      if (warningMessage) uiBridge.notify(ui, warningMessage, "warning");
      return;
    }

    if (breaker.isInCooldown()) {
      delete sections.recalled_memory;
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      return;
    }

    try {
      const cwd = event.systemPromptOptions?.cwd || ctx?.cwd;
      const result = await worker.callMemorySearch(event.prompt, cwd ? String(cwd) : undefined);
      const rendered = breaker.recordSuccess(result);
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      if (rendered) {
        sections.recalled_memory = rendered;
      } else {
        delete sections.recalled_memory;
      }
    } catch (err) {
      // Never block or fail a Pi turn if memory recommendation fails or times out.
      delete sections.recalled_memory;
      const { warningMessage } = breaker.recordFailure(err, mcpBin, worker.getLastStderr());
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      if (warningMessage) uiBridge.notify(ui, warningMessage, "warning");
    }
  };
}

export default function agentMemoryExtension(
  pi: any,
  options?: AgentMemoryExtensionOptions,
) {
  const mcpBin = typeof options?.mcpBin === "string" ? options.mcpBin : MCP_BIN;
  const timeoutMs =
    typeof options?.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : REQUEST_TIMEOUT_MS;
  const failureThreshold =
    typeof options?.failureThreshold === "number" && options.failureThreshold >= 1
      ? Math.trunc(options.failureThreshold)
      : DEFAULT_FAILURE_THRESHOLD;
  const baseCooldownMs =
    typeof options?.baseCooldownMs === "number" && options.baseCooldownMs > 0
      ? options.baseCooldownMs
      : DEFAULT_BASE_COOLDOWN_MS;
  const maxCooldownMs =
    typeof options?.maxCooldownMs === "number" && options.maxCooldownMs >= baseCooldownMs
      ? options.maxCooldownMs
      : Math.max(baseCooldownMs, DEFAULT_MAX_COOLDOWN_MS);
  const now = typeof options?.now === "function" ? options.now : () => Date.now();

  const uiBridge = createUiBridge(pi);
  const breaker = new RecallCircuitBreaker({
    failureThreshold,
    baseCooldownMs,
    maxCooldownMs,
    now,
  });

  const worker = createMcpWorker(mcpBin, timeoutMs, {
    stderrMaxBytes: options?.stderrMaxBytes,
    stderrMaxLines: options?.stderrMaxLines,
    onFatalSpawnError(err: any) {
      const code = err?.code || "SPAWN_ERROR";
      const ui = uiBridge.resolveUi();
      const { warningMessage } = breaker.recordFatal(
        `MCP executable failed to start (${code}): ${mcpBin}`,
        worker.getLastStderr(),
      );
      uiBridge.updateStatus(ui, breaker.getStatusLabel());
      if (warningMessage) uiBridge.notify(ui, warningMessage, "warning");
    },
  });

  if (typeof pi?.registerCommand === "function") {
    pi.registerCommand("memory-recall", {
      description: "Inspect agent-memory recall health, toggle recall on/off, or reset/retry the circuit breaker",
      handler: createMemoryRecallCommandHandler({ breaker, worker, uiBridge, timeoutMs }),
    });
  }

  pi.on(
    "before_agent_start",
    createBeforeAgentStartHandler({ breaker, worker, uiBridge, mcpBin }),
  );
}
