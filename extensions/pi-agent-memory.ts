// Managed by agent-memory (side-model recommender for Pi).
// Injects 0..3 high-relevance historical snippets into `systemPromptOptions.sections["recalled_memory"]`
// before each user turn, preserving Pi's KV prompt cache and never blocking on failure.

import { spawn, type ChildProcessByStdio } from "node:child_process";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";

const MCP_BIN = "__AGENT_MEMORY_MCP__";
const REQUEST_TIMEOUT_MS = 5200;

const LOW_INFO_EXACT = new Set([
  "hi", "hello", "hey", "ok", "okay", "yes", "no", "thanks", "thx", "ty", "good", "nice", "cool",
  "继续", "好的", "好", "嗯", "嗯嗯", "谢谢", "收到", "明白", "可以", "行", "开始", "确认", "是的", "对",
]);

function isLowInformationQuery(query: string): boolean {
  const clean = String(query ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!clean) return true;
  if (LOW_INFO_EXACT.has(clean)) return true;
  if (clean.length <= 2 && !/[\p{Script=Han}]/u.test(clean)) return true;
  return false;
}

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timer: ReturnType<typeof setTimeout>;
};

type McpWorkerChild = ChildProcessByStdio<Writable, Readable, null>;

function createMcpWorker(mcpBin: string, timeoutMs: number) {
  let child: McpWorkerChild | null = null;
  let rl: readline.Interface | null = null;
  let nextId = 1;
  const pending = new Map<number, PendingRequest>();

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
      resetWorker(child, new Error("MCP worker is no longer writable"), { kill: true });
    }

    const proc = spawn(mcpBin, [], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    child = proc;
    process.once("exit", onProcessExit);

    // Do not keep the host process alive when the worker is idle between turns.
    proc.unref();
    (proc.stdin as any)?.unref?.();
    (proc.stdout as any)?.unref?.();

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
        entry.reject(new Error(msg.error.message || "MCP error"));
      } else if (msg.result?.isError) {
        entry.reject(new Error("MCP tool error"));
      } else {
        entry.resolve(msg.result);
      }
    });

    proc.on("error", (err) => {
      resetWorker(proc, err instanceof Error ? err : new Error(String(err)));
    });

    proc.stdin.on("error", (err) => {
      resetWorker(proc, err instanceof Error ? err : new Error(String(err)), { kill: true });
    });

    proc.on("close", (code, signal) => {
      resetWorker(proc, new Error(`MCP worker closed (code=${code}, signal=${signal})`));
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
        reject(new Error(`MCP memory_search timed out after ${timeoutMs}ms`));
        resetWorker(proc, new Error("MCP worker timed out"), { kill: true });
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer });

      const args: Record<string, string> = { query: prompt };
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

  return { callMemorySearch };
}

export default function agentMemoryExtension(
  pi: any,
  options?: { mcpBin?: string; timeoutMs?: number },
) {
  const mcpBin = typeof options?.mcpBin === "string" ? options.mcpBin : MCP_BIN;
  const timeoutMs =
    typeof options?.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : REQUEST_TIMEOUT_MS;
  const worker = createMcpWorker(mcpBin, timeoutMs);

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    const sections = event?.systemPromptOptions?.sections;
    if (!sections || typeof sections !== "object") return;

    if (
      event.messageType !== "user" ||
      typeof event.prompt !== "string" ||
      isLowInformationQuery(event.prompt)
    ) {
      delete sections.recalled_memory;
      return;
    }

    try {
      const cwd = event.systemPromptOptions?.cwd || ctx?.cwd;
      const result = await worker.callMemorySearch(event.prompt, cwd ? String(cwd) : undefined);
      const rendered = result?.structuredContent?.rendered;
      if (typeof rendered === "string" && rendered.trim()) {
        sections.recalled_memory = rendered.trim();
      } else {
        delete sections.recalled_memory;
      }
    } catch {
      // Never block or fail a Pi turn if memory recommendation fails or times out.
      delete sections.recalled_memory;
    }
  });
}
