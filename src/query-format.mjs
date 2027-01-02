/**
 * Pure zero-dependency TTY formatters for interactive query commands:
 * `search`, `sessions`, `turns`, `recommend`, and `sql`.
 */

function safeString(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value instanceof Uint8Array) {
    return `<blob ${value.byteLength} bytes>`;
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return fallback || "[unserializable]";
    }
  }
  return String(value);
}

function sanitizeSingleLine(value, fallback = "") {
  const str = safeString(value, "").replace(/\s+/g, " ").trim();
  return str || fallback;
}

function normalizeNewlines(value) {
  return safeString(value, "").replace(/\r\n?/g, "\n");
}

function formatTimestamp(value) {
  const raw = sanitizeSingleLine(value);
  if (!raw) return "";
  const isoMatch = raw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (isoMatch) return `${isoMatch[1]} ${isoMatch[2]}`;
  return raw;
}

function indentMultiline(value, indent = "    ", emptyPlaceholder = "(empty)") {
  const normalized = normalizeNewlines(value).replace(/\n+$/, "");
  if (!normalized.trim()) {
    return [`${indent}${emptyPlaceholder}`];
  }
  return normalized.split("\n").map((line) => (line.length > 0 ? `${indent}${line}` : ""));
}

export function formatSearchTty(data) {
  const items = Array.isArray(data) ? data.filter((item) => item && typeof item === "object") : [];
  if (items.length === 0) {
    return "No matching memories or messages found.\n";
  }

  const lines = [`Search results (${items.length} match${items.length === 1 ? "" : "es"})`];
  for (let i = 0; i < items.length; i += 1) {
    const hit = items[i];
    const source = sanitizeSingleLine(hit.source);
    const date = formatTimestamp(hit.created_at);
    const role = sanitizeSingleLine(hit.role);
    const headerMeta = [source, date, role && role !== source ? role : null].filter(Boolean).join(" | ");
    const title = sanitizeSingleLine(hit.session_title, "(untitled)");
    lines.push("");
    lines.push(`  ${i + 1}. ${headerMeta ? `[${headerMeta}] ` : ""}${title}`);

    const details = [];
    const sessionId = sanitizeSingleLine(hit.session_id);
    if (sessionId) details.push(`Session: ${sessionId}`);
    const project = sanitizeSingleLine(hit.project);
    if (project) details.push(`Project: ${project}`);
    const category = sanitizeSingleLine(hit.category);
    if (category) details.push(`Category: ${category}`);
    const msgId = sanitizeSingleLine(hit.id);
    if (msgId && sessionId !== `explicit:${msgId}`) details.push(`Message: ${msgId}`);
    if (details.length > 0) {
      lines.push(`     ${details.join(" | ")}`);
    }

    lines.push(...indentMultiline(hit.content, "     ", "(empty message)"));
    const neighbors = Array.isArray(hit.neighbors) ? hit.neighbors.filter((n) => n && typeof n === "object") : [];
    for (const n of neighbors) {
      const rel = sanitizeSingleLine(n.relation, "neighbor");
      const nRole = sanitizeSingleLine(n.role, "unknown");
      lines.push(`     [${rel} · ${nRole}] ${sanitizeSingleLine(n.content, "(empty)")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatSessionsTty(data) {
  const items = Array.isArray(data) ? data.filter((item) => item && typeof item === "object") : [];
  if (items.length === 0) {
    return "No sessions found.\n";
  }

  const lines = [`Sessions (${items.length})`];
  for (const s of items) {
    const id = sanitizeSingleLine(s.id, "(unknown)");
    const source = sanitizeSingleLine(s.source);
    const updated = formatTimestamp(s.updated_at || s.created_at);
    const msgCount =
      s.message_count !== null && s.message_count !== undefined && Number.isFinite(Number(s.message_count))
        ? `${Number(s.message_count)} msg${Number(s.message_count) === 1 ? "" : "s"}`
        : null;
    const project = sanitizeSingleLine(s.project);
    const meta = [source, updated, msgCount, project ? `project:${project}` : null].filter(Boolean).join(" | ");
    const title = sanitizeSingleLine(s.title, "(untitled)");
    lines.push(`  - ${id}${meta ? `  [${meta}]` : ""}  ${title}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatTurnsTty(data) {
  if (!data || typeof data !== "object") {
    return "Session not found.\n";
  }

  const session = data.session && typeof data.session === "object" ? data.session : {};
  const messages = Array.isArray(data.messages) ? data.messages.filter((m) => m && typeof m === "object") : [];
  const title = sanitizeSingleLine(session.title || session.id, "(untitled)");
  const totalMessages =
    data.total_messages !== null && data.total_messages !== undefined && Number.isFinite(Number(data.total_messages))
      ? Number(data.total_messages)
      : messages.length;

  const lines = [`Session: ${title}`];
  const sessionMeta = [];
  const sessionId = sanitizeSingleLine(session.id);
  if (sessionId) sessionMeta.push(`ID: ${sessionId}`);
  const source = sanitizeSingleLine(session.source);
  if (source) sessionMeta.push(`Source: ${source}`);
  const project = sanitizeSingleLine(session.project);
  if (project) sessionMeta.push(`Project: ${project}`);
  if (sessionMeta.length > 0) {
    lines.push(`  ${sessionMeta.join(" | ")}`);
  }
  lines.push(`  Messages: showing ${messages.length} of ${totalMessages}`);

  const anchorId = sanitizeSingleLine(data.anchor_id);
  if (anchorId) {
    if (data.anchor_found === false) {
      lines.push(`  Anchor message ${anchorId} was not found in this session.`);
    } else {
      lines.push(`  Anchor: ${anchorId}`);
    }
  }

  if (messages.length === 0) {
    if (data.anchor_found !== false) {
      lines.push("  No turns found in this session.");
    }
  } else {
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      const turnLabel =
        m.turn_index !== null && m.turn_index !== undefined && Number.isFinite(Number(m.turn_index))
          ? `#${Number(m.turn_index)}`
          : `#${i + 1}`;
      const role = sanitizeSingleLine(m.role, "unknown").toUpperCase();
      const ts = formatTimestamp(m.created_at);
      const msgId = sanitizeSingleLine(m.id);
      const parens = [ts, msgId ? `id=${msgId}` : null].filter(Boolean).join(", ");
      const isAnchor = Boolean(anchorId && msgId && msgId === anchorId);
      lines.push("");
      lines.push(`  [${turnLabel}] ${role}${parens ? ` (${parens})` : ""}${isAnchor ? " [ANCHOR]" : ""}`);
      lines.push(...indentMultiline(m.content, "    ", "(empty message)"));
    }
  }

  if (data.has_more) {
    lines.push("");
    lines.push("More turns available (use --offset or --limit to view additional turns).");
  }

  return `${lines.join("\n")}\n`;
}

export function formatRecommendTty(data) {
  if (!data || typeof data !== "object") {
    return "No recommended memories found.\n";
  }

  const memories = Array.isArray(data.memories) ? data.memories.filter((m) => m && typeof m === "object") : [];
  const mode = sanitizeSingleLine(data.mode, "unknown");
  const candidateCount =
    data.candidateCount !== null && data.candidateCount !== undefined && Number.isFinite(Number(data.candidateCount))
      ? Number(data.candidateCount)
      : 0;

  const lines = [
    "Recommended Memories",
    `  Mode: ${mode} | Candidates: ${candidateCount} | Selected: ${memories.length}`,
  ];

  const skipReason = sanitizeSingleLine(data.skipReason);
  if (skipReason) {
    lines.push(`  Skipped: ${skipReason}`);
  }

  if (data.fallback) {
    const fallbackReason = sanitizeSingleLine(data.fallbackReason);
    lines.push(`  Fallback: yes${fallbackReason ? ` (${fallbackReason})` : ""}`);
  }

  const warnings = Array.isArray(data.warnings) ? data.warnings.map((w) => sanitizeSingleLine(w)).filter(Boolean) : [];
  if (warnings.length > 0) {
    lines.push("  Warnings:");
    for (const warning of warnings) {
      lines.push(`    - ${warning}`);
    }
  }

  if (memories.length === 0) {
    lines.push("  No recommended memories found.");
    return `${lines.join("\n")}\n`;
  }

  for (let i = 0; i < memories.length; i += 1) {
    const m = memories[i];
    const source = sanitizeSingleLine(m.source);
    const timestamp = formatTimestamp(m.timestamp || m.created_at);
    const score =
      m.score !== null && m.score !== undefined && Number.isFinite(Number(m.score))
        ? `score=${Number(m.score)}`
        : null;
    const ref = sanitizeSingleLine(m.session_id)
      ? `session=${sanitizeSingleLine(m.session_id)}`
      : sanitizeSingleLine(m.message_id || m.id)
        ? `id=${sanitizeSingleLine(m.message_id || m.id)}`
        : null;
    const meta = [source, timestamp, score, ref].filter(Boolean).join(" | ");
    lines.push("");
    lines.push(`  ${i + 1}.${meta ? ` [${meta}]` : ""}`);

    const reason = sanitizeSingleLine(m.reason);
    if (reason) {
      lines.push(`     Reason: ${reason}`);
    }

    const summaryText = m.summary !== undefined && m.summary !== null && safeString(m.summary).trim()
      ? m.summary
      : m.content;
    lines.push(...indentMultiline(summaryText, "     ", "(no summary)"));
  }

  return `${lines.join("\n")}\n`;
}

export function formatSqlTty(data) {
  const rows = Array.isArray(data) ? data : [];
  if (rows.length === 0) {
    return "Query returned 0 rows.\n";
  }

  const lines = [`SQL Results (${rows.length} row${rows.length === 1 ? "" : "s"})`];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    lines.push("");
    lines.push(`  Row ${i + 1}:`);
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      lines.push(`    ${row === null || row === undefined ? "NULL" : safeString(row)}`);
      continue;
    }
    const entries = Object.entries(row);
    if (entries.length === 0) {
      lines.push("    (empty row)");
      continue;
    }
    for (const [col, val] of entries) {
      if (val === null || val === undefined) {
        lines.push(`    ${col}: NULL`);
        continue;
      }
      const formatted = normalizeNewlines(safeString(val));
      if (formatted.includes("\n")) {
        lines.push(`    ${col}:`);
        for (const subline of formatted.split("\n")) {
          lines.push(subline.length > 0 ? `      ${subline}` : "");
        }
      } else {
        lines.push(`    ${col}: ${formatted}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}
