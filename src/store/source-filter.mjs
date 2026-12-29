/**
 * Shared source filter parser/resolver and canonical source lists for federated local SQLite and Obelisk stores.
 */

export const CANONICAL_AGENT_SOURCES = Object.freeze([
  Object.freeze({ id: "alma", label: "Alma" }),
  Object.freeze({ id: "pi", label: "Pi" }),
  Object.freeze({ id: "claude", label: "Claude" }),
  Object.freeze({ id: "codex", label: "Codex" }),
  Object.freeze({ id: "antigravity", label: "Antigravity" }),
  Object.freeze({ id: "cursor", label: "Cursor" }),
]);

export const CANONICAL_SEARCH_SOURCES = Object.freeze([
  "explicit",
  ...CANONICAL_AGENT_SOURCES.map((s) => s.id),
  "obelisk",
]);

export const CANONICAL_SESSION_SOURCES = Object.freeze([
  ...CANONICAL_AGENT_SOURCES.map((s) => s.id),
  "obelisk",
]);

export function resolveSourceFilter(source) {
  const clean = typeof source === "string" ? source.trim() : "";
  if (!clean) {
    return {
      raw: null,
      queryLocal: true,
      queryExplicit: true,
      queryObelisk: true,
      localSource: null,
      obeliskSubSource: null,
    };
  }
  if (clean === "explicit") {
    return {
      raw: "explicit",
      queryLocal: false,
      queryExplicit: true,
      queryObelisk: false,
      localSource: null,
      obeliskSubSource: null,
    };
  }
  if (clean === "obelisk") {
    return {
      raw: "obelisk",
      queryLocal: false,
      queryExplicit: false,
      queryObelisk: true,
      localSource: null,
      obeliskSubSource: null,
    };
  }
  if (clean.startsWith("obelisk:")) {
    const subSource = clean.slice("obelisk:".length).trim() || null;
    return {
      raw: clean,
      queryLocal: false,
      queryExplicit: false,
      queryObelisk: true,
      localSource: null,
      obeliskSubSource: subSource,
    };
  }
  return {
    raw: clean,
    queryLocal: true,
    queryExplicit: false,
    queryObelisk: true,
    localSource: clean,
    obeliskSubSource: clean,
  };
}
