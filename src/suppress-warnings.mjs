/**
 * Suppress Node.js ExperimentalWarning stderr noise (e.g., built-in node:sqlite)
 * when agent-memory is invoked directly via npm/npx without the Nix wrapper.
 * Import this module first in entry points before any module that imports node:sqlite.
 */

const originalEmitWarning = process.emitWarning;

if (typeof originalEmitWarning === "function" && !originalEmitWarning.__agentMemoryWrapped) {
  const wrappedEmitWarning = function emitWarning(warning, ...args) {
    const type =
      typeof args[0] === "string"
        ? args[0]
        : args[0] && typeof args[0] === "object"
          ? args[0].type
          : warning && typeof warning === "object"
            ? warning.name
            : undefined;
    if (type === "ExperimentalWarning") {
      return;
    }
    return originalEmitWarning.call(this, warning, ...args);
  };
  wrappedEmitWarning.__agentMemoryWrapped = true;
  process.emitWarning = wrappedEmitWarning;
}
