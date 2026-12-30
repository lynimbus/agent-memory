// Managed by agent-memory (side-model recommender for Pi).
// Injects 0..3 high-relevance historical snippets into `systemPromptOptions.sections["recalled_memory"]`
// before each user turn, preserving Pi's KV prompt cache and never blocking on failure.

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
const TOOL_ERROR_MAX_CHARS = 300;
const MAX_RECALLED_SUMMARIES = 3;
const RECALLED_SUMMARY_MAX_CHARS = 160;
const LAST_RENDERED_MAX_CHARS = 2400;
const FATAL_SPAWN_ERROR_CODES = new Set(["ENOENT", "EACCES", "EISDIR", "ENOEXEC"]);

// __AGENT_MEMORY_PROMPT_FILTER_BEGIN__
function isLowInformationQuery(query: string): boolean {
  return !String(query ?? "").trim();
}
// __AGENT_MEMORY_PROMPT_FILTER_END__

function isFatalSpawnError(err: any): boolean {
  const code = err && typeof err === "object" ? err.code : null;
  return typeof code === "string" && FATAL_SPAWN_ERROR_CODES.has(code);
}

function getFatalConfigError(mcpBin: string): string | null {
  const trimmed = String(mcpBin ?? "").trim();
  if (!trimmed) {
    return "Memory recall helper path is empty — run 'agent-memory install-targets'";
  }
  if (trimmed.includes(UNREPLACED_MCP_PLACEHOLDER)) {
    return "Unreplaced memory recall placeholder — run 'agent-memory install-targets'";
  }
  return null;
}

function formatSingleLineSummary(raw: unknown, maxChars = RECALLED_SUMMARY_MAX_CHARS): string {
  const normalized = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractMcpToolErrorMessage(result: any, maxChars = TOOL_ERROR_MAX_CHARS): string {
  const content = Array.isArray(result?.content) ? result.content : [];
  const parts = content
    .map((item: any) =>
      item &&
      typeof item === "object" &&
      (item.type === undefined || item.type === "text") &&
      typeof item.text === "string"
        ? item.text.trim()
        : "",
    )
    .filter(Boolean);
  const joined = formatSingleLineSummary(parts.join(" | "), maxChars);
  return joined || "Memory recall tool error";
}

function truncateText(raw: string, maxChars = LAST_RENDERED_MAX_CHARS): string {
  if (!raw || raw.length <= maxChars) return raw;
  const suffix = "\n… (truncated)";
  if (maxChars <= suffix.length) return raw.slice(0, Math.max(0, maxChars));
  return `${raw.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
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

type McpWorkerChild = ChildProcessByStdio<Writable, Readable, Readable>;

type RecallHealthState =
  | "idle"
  | "healthy"
  | "degraded"
  | "disabled"
  | "cooldown"
  | "fatal"
  | "paused"
  | "unsupported";

type RecallMetadata = {
  mode: string | null;
  fallback: boolean;
  fallbackReason: string | null;
  candidateCount: number | null;
  recalledCount: number;
  skipReason: string | null;
  summaries: string[];
  rendered: string;
  updatedAt: number;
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
) {
  let child: McpWorkerChild | null = null;
  let rl: readline.Interface | null = null;
  let nextId = 1;
  const pending = new Map<number, PendingRequest>();
  const stderrBuffer = createStderrBuffer({ maxBytes: stderrMaxBytes, maxLines: stderrMaxLines });
  let lastStderr = "";

  function snapshotStderr() {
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

    if (pending.size > 0) {
      const entries = Array.from(pending.values());
      pending.clear();
      for (const entry of entries) {
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
    }
  }

  function ensureWorker(): McpWorkerChild {
    if (child && child.exitCode === null && !child.killed && !child.stdin.destroyed) {
      return child;
    }

    if (child) {
      resetWorker(child, new Error("Memory recall helper is no longer writable"), { kill: true });
    }

    stderrBuffer.clear();

    const proc = spawn(mcpBin, [], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    process.once("exit", onProcessExit);

    // Do not keep the host process alive when the worker is idle between turns.
    proc.unref();
    (proc.stdin as any)?.unref?.();
    (proc.stdout as any)?.unref?.();
    (proc.stderr as any)?.unref?.();

    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderrBuffer.push(chunk);
      snapshotStderr();
    });
    proc.stderr.on("error", () => {
      // Ignore stderr stream errors during shutdown.
    });

    const reader = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl = reader;

    reader.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        // Ignore malformed non-JSON lines on stdout.
        return;
      }
      if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
      const entry = pending.get(msg.id);
      if (!entry) return;

      pending.delete(msg.id);
      clearTimeout(entry.timer);

      if (msg.error) {
        entry.reject(new Error(msg.error.message || "Memory recall error"));
      } else if (msg.result?.isError) {
        entry.reject(new Error(extractMcpToolErrorMessage(msg.result)));
      } else {
        entry.resolve(msg.result);
      }
    });

    proc.on("error", (err) => {
      snapshotStderr();
      if (isFatalSpawnError(err)) {
        onFatalSpawnError?.(err);
      }
      resetWorker(proc, err instanceof Error ? err : new Error(String(err)));
    });

    proc.stdin.on("error", (err) => {
      resetWorker(proc, err instanceof Error ? err : new Error(String(err)), { kill: true });
    });

    proc.on("close", (code, signal) => {
      snapshotStderr();
      resetWorker(proc, new Error(`Memory recall helper exited (code=${code}, signal=${signal})`));
    });

    return proc;
  }

  function callMemorySearch(prompt: string, cwd?: string): Promise<any> {
    return new Promise((resolve, reject) => {
      let proc: McpWorkerChild;
      try {
        proc = ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }

      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        snapshotStderr();
        reject(new Error(`Memory recall timed out after ${timeoutMs}ms`));
        resetWorker(proc, new Error("Memory recall helper timed out"), { kill: true });
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer });

      const args: Record<string, string | boolean> = { query: prompt, automatic: true };
      if (cwd) args.cwd = cwd;

      const payload = `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "memory_search", arguments: args },
      })}\n`;

      try {
        proc.stdin.write(payload, (err) => {
          if (!err) return;
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(err);
          }
          resetWorker(proc, err, { kill: true });
        });
      } catch (err) {
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          clearTimeout(entry.timer);
        }
        resetWorker(proc, err instanceof Error ? err : new Error(String(err)), { kill: true });
        reject(err);
      }
    });
  }

  function closeWorker() {
    resetWorker(null, new Error("Memory recall helper reset"), { kill: true });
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

  let enabled = true;
  let health: RecallHealthState = "idle";
  let consecutiveFailures = 0;
  let openCount = 0;
  let cooldownUntil = 0;
  let fatalReason: string | null = null;
  let lastError: string | null = null;
  let lastStderrExcerpt: string | null = null;
  let warnedForStreak = false;
  let hostUnsupported = false;
  let warnedUnsupportedHost = false;
  let lastRecall: RecallMetadata | null = null;
  let activeUi: any = pi?.ui ?? null;

  function resolveUi(ctx?: any) {
    const ui = ctx?.ui ?? activeUi ?? pi?.ui ?? null;
    if (ctx?.ui) activeUi = ctx.ui;
    return ui;
  }

  function deriveActiveHealth(currentNow = now()): RecallHealthState {
    if (hostUnsupported) return "unsupported";
    if (fatalReason) return "fatal";
    if (cooldownUntil > currentNow) return "cooldown";
    if (lastRecall) {
      if (lastRecall.skipReason === "disabled") return "disabled";
      if (lastRecall.mode === "skipped") return "idle";
      return lastRecall.fallback ? "degraded" : "healthy";
    }
    return "idle";
  }

  function getStatusLabel(): string {
    if (!enabled) return "memory: paused";
    if (hostUnsupported) return "memory: unsupported";
    if (fatalReason) return "memory: error";
    if (cooldownUntil > now()) return "memory: cooldown";
    if (health === "disabled" || lastRecall?.skipReason === "disabled") return "memory: disabled";
    if (health === "degraded") {
      return lastRecall && lastRecall.recalledCount > 0
        ? `memory: fallback (${lastRecall.recalledCount})`
        : "memory: fallback";
    }
    if (health === "healthy") {
      return lastRecall && lastRecall.recalledCount > 0
        ? `memory: ok (${lastRecall.recalledCount})`
        : "memory: ok";
    }
    return "memory: idle";
  }

  function recordSkipped(skipReason: string, ui: any, { updateUi = true } = {}) {
    lastRecall = {
      mode: "skipped",
      fallback: false,
      fallbackReason: null,
      candidateCount: null,
      recalledCount: 0,
      skipReason,
      summaries: [],
      rendered: "",
      updatedAt: now(),
    };
    health = !enabled ? "paused" : deriveActiveHealth();
    if (updateUi) {
      updateStatus(ui);
    }
  }

  function updateStatus(ui: any) {
    if (typeof ui?.setStatus !== "function") return;
    try {
      ui.setStatus("agent-memory", getStatusLabel());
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

  function notifyWarningOnce(ui: any, message: string) {
    if (warnedForStreak) return;
    warnedForStreak = true;
    notify(ui, message, "warning");
  }

  function formatFatalWarning(reason: string): string {
    const suffix = lastStderrExcerpt ? ` (details: ${lastStderrExcerpt})` : "";
    return `Memory recall stopped: ${reason}${suffix}. Run /memory-recall status for details or /memory-recall reset after fixing the setup.`;
  }

  function recordFatal(reason: string, ui: any) {
    fatalReason = reason;
    lastError = reason;
    const stderr = formatStderrExcerpt(worker.getLastStderr());
    if (stderr) lastStderrExcerpt = stderr;
    cooldownUntil = Number.POSITIVE_INFINITY;
    recordSkipped("fatal_error", ui, { updateUi: false });
    health = "fatal";
    updateStatus(ui);
    notifyWarningOnce(ui, formatFatalWarning(reason));
  }

  const worker = createMcpWorker(mcpBin, timeoutMs, {
    stderrMaxBytes: options?.stderrMaxBytes,
    stderrMaxLines: options?.stderrMaxLines,
    onFatalSpawnError(err: any) {
      const code = err?.code || "SPAWN_ERROR";
      recordFatal(`Memory recall helper could not start (${code}): ${mcpBin}`, resolveUi());
    },
  });

  function recordFailure(err: any, ui: any) {
    const stderr = formatStderrExcerpt(worker.getLastStderr());
    if (stderr) lastStderrExcerpt = stderr;

    if (fatalReason) {
      recordSkipped("fatal_error", ui, { updateUi: false });
      health = "fatal";
      updateStatus(ui);
      notifyWarningOnce(ui, formatFatalWarning(fatalReason));
      return;
    }

    if (isFatalSpawnError(err)) {
      recordFatal(`Memory recall helper could not start (${err.code}): ${mcpBin}`, ui);
      return;
    }

    lastError = err instanceof Error ? err.message : String(err);
    consecutiveFailures += 1;

    if (consecutiveFailures >= failureThreshold) {
      openCount += 1;
      const cooldownMs = Math.min(maxCooldownMs, baseCooldownMs * 2 ** (openCount - 1));
      cooldownUntil = now() + cooldownMs;
      recordSkipped("cooldown", ui, { updateUi: false });
      health = "cooldown";
      updateStatus(ui);
      const secs = Math.max(1, Math.round(cooldownMs / 1000));
      const suffix = lastStderrExcerpt ? ` (details: ${lastStderrExcerpt})` : "";
      notifyWarningOnce(
        ui,
        `Memory recall temporarily paused for ${secs}s after ${consecutiveFailures} failed attempts: ${lastError}${suffix}. Run /memory-recall status for details or /memory-recall reset to retry now.`,
      );
      return;
    }

    recordSkipped("error", ui);
  }

  function recordSuccess(result: any, ui: any): string {
    consecutiveFailures = 0;
    openCount = 0;
    cooldownUntil = 0;
    fatalReason = null;
    lastError = null;
    warnedForStreak = false;

    const sc =
      result?.structuredContent && typeof result.structuredContent === "object"
        ? result.structuredContent
        : {};
    const rendered = typeof sc.rendered === "string" ? sc.rendered.trim() : "";
    const rawMemories = Array.isArray(sc.memories) ? sc.memories : [];
    const recalledCount = rawMemories.length > 0 ? rawMemories.length : rendered ? 1 : 0;
    const summaries = rawMemories
      .slice(0, MAX_RECALLED_SUMMARIES)
      .map((item: any) =>
        formatSingleLineSummary(
          typeof item === "string" ? item : item?.content ?? item?.summary ?? "",
        ),
      )
      .filter(Boolean);
    const boundedRendered = truncateText(rendered, LAST_RENDERED_MAX_CHARS);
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

    lastRecall = {
      mode,
      fallback,
      fallbackReason,
      candidateCount,
      recalledCount,
      skipReason,
      summaries,
      rendered: boundedRendered,
      updatedAt: now(),
    };
    health =
      skipReason === "disabled"
        ? "disabled"
        : mode === "skipped"
          ? "idle"
          : fallback
            ? "degraded"
            : "healthy";
    updateStatus(ui);
    return rendered;
  }

  function resetCircuitBreaker(ui: any) {
    fatalReason = null;
    consecutiveFailures = 0;
    openCount = 0;
    cooldownUntil = 0;
    warnedForStreak = false;
    lastError = null;
    lastStderrExcerpt = null;
    worker.closeWorker();
    worker.clearStderr();
    health = !enabled ? "paused" : hostUnsupported ? "unsupported" : "idle";
    updateStatus(ui);
  }

  function formatStatusReport(): string {
    const currentNow = now();
    const effectiveState: RecallHealthState = !enabled
      ? "paused"
      : hostUnsupported
        ? "unsupported"
        : fatalReason
          ? "fatal"
          : cooldownUntil > currentNow
            ? "cooldown"
            : health;
    const lines = [
      `Memory recall status: ${effectiveState}`,
      `Enabled: ${enabled ? "on" : "off"}`,
      `Timeout: ${timeoutMs}ms`,
    ];

    if (hostUnsupported) {
      lines.push(
        "Host support: This Pi host does not expose systemPromptOptions.sections for memory injection.",
      );
      lines.push("Next step: Update Pi to a version that supports prompt sections.");
    } else if (!enabled) {
      lines.push("Next step: Run /memory-recall on to resume memory recall.");
    } else if (fatalReason) {
      lines.push(`Problem: ${fatalReason}`);
      lines.push(
        "Next step: Fix the setup (for example, run 'agent-memory install-targets'), then run /memory-recall reset.",
      );
    } else if (cooldownUntil > currentNow) {
      const remainingMs = Math.max(0, cooldownUntil - currentNow);
      lines.push(
        `Cooldown: Temporarily paused for ${Math.ceil(remainingMs / 1000)}s after ${consecutiveFailures} consecutive failure${consecutiveFailures === 1 ? "" : "s"}.`,
      );
      lines.push("Next step: Wait for cooldown to finish or run /memory-recall reset to retry now.");
    } else if (effectiveState === "disabled") {
      lines.push(
        "Config: Automatic recall is disabled in agent-memory config (recommender.enabled: false).",
      );
      lines.push(
        "Next step: Set recommender.enabled to true in config.json to re-enable automatic recall.",
      );
    } else if (consecutiveFailures > 0) {
      lines.push(
        `Recent failures: ${consecutiveFailures} (will retry on the next turn, or run /memory-recall reset now).`,
      );
    }

    if (lastRecall) {
      if (lastRecall.mode === "skipped") {
        const reasonPart = lastRecall.skipReason ? ` (${lastRecall.skipReason})` : "";
        lines.push(`Last recall: skipped${reasonPart}`);
      } else {
        const methodLabel = lastRecall.fallback
          ? "heuristic fallback"
          : lastRecall.mode === "llm"
            ? "LLM recommender"
            : lastRecall.mode || "default";
        const memoryWord = lastRecall.recalledCount === 1 ? "memory" : "memories";
        const candidatePart =
          lastRecall.candidateCount !== null
            ? `, ${lastRecall.candidateCount} candidates checked`
            : "";
        lines.push(
          `Last recall: ${lastRecall.recalledCount} ${memoryWord} recalled (${methodLabel}${candidatePart})`,
        );
      }
      if (lastRecall.fallbackReason) {
        lines.push(`Fallback reason: ${lastRecall.fallbackReason}`);
      }
      if (lastRecall.skipReason) {
        lines.push(`Skip reason: ${lastRecall.skipReason}`);
      }
      if (lastRecall.summaries.length > 0) {
        lines.push("Recalled memories:");
        for (const summary of lastRecall.summaries) {
          lines.push(`  - ${summary}`);
        }
        lines.push("Tip: Run /memory-recall last to view the full recalled context.");
      } else if (lastRecall.rendered) {
        lines.push("Tip: Run /memory-recall last to view the full recalled context.");
      }
    } else {
      lines.push("Last recall: none yet");
    }

    if (lastError && lastError !== fatalReason) {
      lines.push(`Last error: ${lastError}`);
    }
    const stderrExcerpt = lastStderrExcerpt || formatStderrExcerpt(worker.getLastStderr());
    if (stderrExcerpt) {
      lines.push(`Error details: ${stderrExcerpt}`);
    }
    return lines.join("\n");
  }

  function formatLastRecallReport(): string {
    if (!lastRecall) {
      return "No memories have been injected in this session yet.";
    }
    if (!lastRecall.rendered) {
      const reasonSuffix = lastRecall.skipReason ? ` (${lastRecall.skipReason})` : "";
      return `No memories were injected on the last turn${reasonSuffix}.`;
    }
    const memoryWord = lastRecall.recalledCount === 1 ? "memory" : "memories";
    return `Last recalled context (${lastRecall.recalledCount} ${memoryWord}):\n${lastRecall.rendered}`;
  }

  if (typeof pi?.registerCommand === "function") {
    pi.registerCommand("memory-recall", {
      description:
        "Inspect agent-memory recall status, view last recalled memories, pause/resume recall, or retry after errors",
      handler(args?: string, ctx?: any) {
        const ui = resolveUi(ctx);
        const sub = String(args ?? "").trim().toLowerCase().split(/\s+/)[0] || "status";

        let message: string;
        if (sub === "status") {
          message = formatStatusReport();
        } else if (sub === "last") {
          message = formatLastRecallReport();
        } else if (sub === "on" || sub === "enable") {
          enabled = true;
          health = deriveActiveHealth();
          updateStatus(ui);
          message = `Memory recall enabled.\n${formatStatusReport()}`;
        } else if (sub === "off" || sub === "disable" || sub === "pause") {
          enabled = false;
          health = "paused";
          updateStatus(ui);
          message = "Memory recall paused for this session.";
        } else if (sub === "toggle") {
          enabled = !enabled;
          health = enabled ? deriveActiveHealth() : "paused";
          updateStatus(ui);
          message = enabled ? "Memory recall enabled." : "Memory recall paused for this session.";
        } else if (sub === "reset" || sub === "retry") {
          resetCircuitBreaker(ui);
          message = "Memory recall reset. The next user turn will try recalling memories again.";
        } else {
          message = "Usage: /memory-recall [status|last|on|off|toggle|reset|retry]";
        }

        notify(ui, message, "info");
        return message;
      },
    });
  }

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    const ui = resolveUi(ctx);
    const sections = event?.systemPromptOptions?.sections;
    if (!sections || typeof sections !== "object") {
      hostUnsupported = true;
      if (enabled) {
        health = "unsupported";
      }
      updateStatus(ui);
      if (!warnedUnsupportedHost) {
        warnedUnsupportedHost = true;
        notify(
          ui,
          "Memory recall is unavailable because this Pi host does not expose systemPromptOptions.sections. Run /memory-recall status for details.",
          "warning",
        );
      }
      return;
    }

    if (hostUnsupported) {
      hostUnsupported = false;
    }

    if (event.messageType !== "user") {
      delete sections.recalled_memory;
      return;
    }

    if (!enabled) {
      delete sections.recalled_memory;
      recordSkipped("paused", ui);
      return;
    }

    if (typeof event.prompt !== "string" || isLowInformationQuery(event.prompt)) {
      delete sections.recalled_memory;
      recordSkipped("low_information", ui);
      return;
    }

    if (fatalReason) {
      delete sections.recalled_memory;
      recordSkipped("fatal_error", ui);
      return;
    }

    const configErr = getFatalConfigError(mcpBin);
    if (configErr) {
      delete sections.recalled_memory;
      recordFatal(configErr, ui);
      return;
    }

    if (cooldownUntil > now()) {
      delete sections.recalled_memory;
      recordSkipped("cooldown", ui);
      return;
    }

    try {
      const cwd = event.systemPromptOptions?.cwd || ctx?.cwd;
      const result = await worker.callMemorySearch(event.prompt, cwd ? String(cwd) : undefined);
      const rendered = recordSuccess(result, ui);
      if (rendered) {
        sections.recalled_memory = rendered;
      } else {
        delete sections.recalled_memory;
      }
    } catch (err) {
      // Never block or fail a Pi turn if memory recommendation fails or times out.
      delete sections.recalled_memory;
      recordFailure(err, ui);
    }
  });
}
