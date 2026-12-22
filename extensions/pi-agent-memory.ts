// Managed by agent-memory (side-model recommender for Pi).
// Injects 0..3 high-relevance historical snippets into `systemPromptOptions.sections["recalled_memory"]`
// before each user turn, preserving Pi's KV prompt cache and never blocking on failure.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CLI_BIN = "__AGENT_MEMORY_CLI__";

export default function agentMemoryExtension(pi: any) {
  pi.on("before_agent_start", async (event: any, ctx: any) => {
    const sections = event?.systemPromptOptions?.sections;
    if (!sections || typeof sections !== "object") return;

    if (event.messageType !== "user" || typeof event.prompt !== "string" || !event.prompt.trim()) {
      delete sections.recalled_memory;
      return;
    }

    try {
      const args = ["recommend", "--prompt", event.prompt];
      const cwd = event.systemPromptOptions?.cwd || ctx?.cwd;
      if (cwd) args.push("--cwd", String(cwd));

      const { stdout } = await execFileAsync(CLI_BIN, args, {
        timeout: 5200,
        maxBuffer: 256 * 1024,
      });
      const parsed = JSON.parse(stdout || "{}");
      if (typeof parsed.rendered === "string" && parsed.rendered.trim()) {
        sections.recalled_memory = parsed.rendered.trim();
      } else {
        delete sections.recalled_memory;
      }
    } catch {
      // Never block or fail a Pi turn if memory recommendation times out.
      delete sections.recalled_memory;
    }
  });
}
