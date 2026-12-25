/**
 * Zero-dependency vector normalization, Float32Array BLOB serialization,
 * cosine similarity scoring, and Reciprocal Rank Fusion (RRF).
 */

/**
 * Normalize a numeric array or Float32Array to unit L2 length.
 * Returns null if input is empty, contains non-finite values, or has zero norm.
 */
export function normalizeVector(values) {
  if (!values || typeof values.length !== "number" || values.length === 0) return null;
  const len = values.length;
  const out = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) return null;
  for (let i = 0; i < len; i += 1) {
    out[i] /= norm;
  }
  return out;
}

/**
 * Encode a Float32Array as a Uint8Array view suitable for SQLite BLOB binding.
 */
export function encodeVectorBlob(vec) {
  if (!(vec instanceof Float32Array) || vec.length === 0) {
    throw new Error("encodeVectorBlob requires a non-empty Float32Array");
  }
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

/**
 * Decode a SQLite BLOB (Uint8Array / Buffer / ArrayBuffer) into a Float32Array.
 * Returns null on invalid byte length or dimension mismatch.
 */
export function decodeVectorBlob(blob, expectedDims = null) {
  if (!blob) return null;
  let bytes;
  if (blob instanceof Uint8Array) {
    bytes = blob;
  } else if (blob instanceof ArrayBuffer) {
    bytes = new Uint8Array(blob);
  } else if (ArrayBuffer.isView(blob)) {
    bytes = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  } else {
    return null;
  }
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
  const dims = bytes.byteLength / 4;
  if (expectedDims !== null && expectedDims !== undefined && dims !== expectedDims) {
    return null;
  }
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, dims);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer, 0, dims);
}

/**
 * Compute cosine similarity between two unit-normalized Float32Arrays.
 * Returns null if dimensions do not match or vectors are empty.
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return null;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
  }
  if (!Number.isFinite(dot)) return null;
  if (dot > 1) return 1;
  if (dot < -1) return -1;
  return dot;
}

export function hitFusionKey(hit) {
  const prefix = hit?.explicit || hit?.source === "explicit" ? "explicit" : String(hit?.source || "local");
  return `${prefix}|${String(hit?.id ?? "")}`;
}

/**
 * Combine lexical and vector ranked hit lists using Reciprocal Rank Fusion (RRF).
 * score(doc) = sum_i (weight_i / (k + rank_i)) where rank_i is 1-based.
 */
export function fuseWithRrf(
  lexicalHits = [],
  vectorHits = [],
  { limit = 15, k = 60, lexicalWeight = 1, vectorWeight = 1 } = {},
) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const safeK = Math.max(1, Number(k) || 60);
  const byKey = new Map();

  for (let i = 0; i < lexicalHits.length; i += 1) {
    const hit = lexicalHits[i];
    if (!hit) continue;
    const key = hitFusionKey(hit);
    const contrib = lexicalWeight / (safeK + i + 1);
    const existing = byKey.get(key);
    if (existing) {
      existing.rrfScore += contrib;
      existing.hasLexical = true;
    } else {
      byKey.set(key, {
        hit: { ...hit },
        rrfScore: contrib,
        similarity: typeof hit.similarity === "number" ? hit.similarity : null,
        hasLexical: true,
        hasVector: false,
      });
    }
  }

  for (let i = 0; i < vectorHits.length; i += 1) {
    const hit = vectorHits[i];
    if (!hit) continue;
    const key = hitFusionKey(hit);
    const contrib = vectorWeight / (safeK + i + 1);
    const sim = typeof hit.similarity === "number" && Number.isFinite(hit.similarity) ? hit.similarity : null;
    const existing = byKey.get(key);
    if (existing) {
      existing.rrfScore += contrib;
      existing.hasVector = true;
      if (sim !== null && (existing.similarity === null || sim > existing.similarity)) {
        existing.similarity = sim;
      }
    } else {
      byKey.set(key, {
        hit: { ...hit },
        rrfScore: contrib,
        similarity: sim,
        hasLexical: false,
        hasVector: true,
      });
    }
  }

  const merged = [...byKey.values()];
  merged.sort((a, b) => {
    const rrfDiff = b.rrfScore - a.rrfScore;
    if (Math.abs(rrfDiff) > 1e-12) return rrfDiff;
    const simA = a.similarity ?? -Infinity;
    const simB = b.similarity ?? -Infinity;
    if (simB !== simA) return simB - simA;
    return Number(b.hit.created_at_ms || 0) - Number(a.hit.created_at_ms || 0);
  });

  return merged.slice(0, safeLimit).map((entry) => ({
    ...entry.hit,
    rrf_score: Math.round(entry.rrfScore * 1_000_000) / 1_000_000,
    ...(entry.similarity !== null ? { similarity: Math.round(entry.similarity * 10_000) / 10_000 } : {}),
    match_type: entry.hasLexical && entry.hasVector ? "hybrid" : entry.hasVector ? "vector" : "lexical",
  }));
}
