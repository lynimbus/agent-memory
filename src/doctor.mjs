/**
 * Read-only configuration inspection (`config`) and environment/health
 * diagnostics (`doctor`).
 *
 * Guardrails:
 *   - Strictly read-only: never creates directories/files or mutates state.
 *   - Never prints or returns raw API keys or bearer tokens.
 *   - Offline and fast by default; network probes run only with `checkApi: true`.
 *
 * Thin facade preserving all doctor exports across config-view, runtime, api,
 * sources, targets, and index submodules.
 */

export { formatConfigTty, formatConfigView } from "./doctor/config-view.mjs";
export { formatDoctorTty, runDoctor } from "./doctor/index.mjs";
