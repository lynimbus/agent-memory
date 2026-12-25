/**
 * Shared source filter parser/resolver for federated local SQLite and Obelisk stores.
 */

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
