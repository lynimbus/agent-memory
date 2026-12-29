/**
 * Shared warning callback composition helper for federated store and worker clients.
 */

export function resolveWarningHandler(ctxOnWarning, callOnWarning) {
  const hasCtx = typeof ctxOnWarning === "function";
  const hasCall = typeof callOnWarning === "function";
  if (hasCtx && hasCall) {
    return (msg) => {
      ctxOnWarning(msg);
      callOnWarning(msg);
    };
  }
  if (hasCall) return callOnWarning;
  if (hasCtx) return ctxOnWarning;
  return null;
}
