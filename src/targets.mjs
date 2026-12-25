/**
 * Target synchronization:
 *   1. Injects shared L0 (MEMORY.md) + L0.5 (RECENT.md) + L1 (INDEX.md) into Alma,
 *      Pi, Antigravity, and (when enabled) Claude Code and Codex CLI using safe
 *      marker blocks that never disturb Magpie or user-authored rules.
 *   2. Registers the unified `agent-memory` MCP server in Alma, Antigravity,
 *      Claude Code, Codex CLI, and Cursor.
 *   3. Installs the Pi side-model Recommender extension.
 *
 * Thin facade preserving all target exports across registry, markers, codex-toml,
 * mcp-json, alma, and install submodules.
 */

export { removeCodexMcpToml, upsertCodexMcpToml } from "./targets/codex-toml.mjs";
export {
  derivePiExtensionTimeoutMs,
  installTargetIntegrations,
  uninstallTargetIntegrations,
} from "./targets/install.mjs";
export { buildSharedMemoryBlock, injectTargets } from "./targets/markers.mjs";
export {
  KNOWN_TARGETS,
  isTargetConfigDirDetected,
  normalizeTargetSelection,
} from "./targets/registry.mjs";
