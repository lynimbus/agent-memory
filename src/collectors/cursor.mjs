/**
 * Native L2 collector for Cursor
 * (globalStorage/state.vscdb & workspaceStorage/<hash>/state.vscdb).
 */

import fs from "node:fs";
import path from "node:path";

import { compileProjectMatcher, isEnabled, normalizeProjectPath } from "../config.mjs";
import { getMeta, ingestBatch, setMeta, withArchiveDb, withReadonlyDb } from "../store.mjs";
import { sanitizeSingleLine, stripPrivateTags, stripSystemWrappers, toIsoAndMs } from "../utils.mjs";
import {
  extractProjectFromContainers,
  extractTextBlocks,
  formatErrorMessage,
  pushErrorSample,
  readDbFingerprints,
  sameStatFingerprint,
} from "./shared.mjs";

function fileUriToProjectPath(rawUri) {
  if (typeof rawUri !== "string" || !rawUri.trim()) return null;
  const trimmed = rawUri.trim();
  if (trimmed.startsWith("file://")) {
    try {
      let pathname = decodeURIComponent(new URL(trimmed).pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) {
        pathname = pathname.slice(1);
      }
      return normalizeProjectPath(pathname) || null;
    } catch {
      return null;
    }
  }
  return normalizeProjectPath(trimmed) || null;
}

function readCursorWorkspaceProject(workspaceJsonPath) {
  if (!workspaceJsonPath || !fs.existsSync(workspaceJsonPath)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(workspaceJsonPath, "utf8"));
    if (!doc || typeof doc !== "object") return null;
    const raw = doc.folder || doc.workspace || doc.configuration || null;
    return fileUriToProjectPath(raw);
  } catch {
    return null;
  }
}

export function discoverCursorDbPaths(storageDir) {
  if (!storageDir || !fs.existsSync(storageDir)) return [];
  let st;
  try {
    st = fs.statSync(storageDir);
  } catch {
    return [];
  }

  const out = [];
  const seenReal = new Set();
  const addCandidate = (dbPath, workspaceJsonPath = null) => {
    if (!dbPath || !fs.existsSync(dbPath)) return;
    try {
      const dbStat = fs.statSync(dbPath);
      if (!dbStat.isFile()) return;
      const real = fs.realpathSync(dbPath);
      if (seenReal.has(real)) return;
      seenReal.add(real);
      out.push({ dbPath, realPath: real, workspaceJsonPath });
    } catch {
      // Ignore unreadable candidate during discovery; collector/doctor handle errors.
    }
  };

  if (st.isFile()) {
    addCandidate(storageDir, path.join(path.dirname(storageDir), "workspace.json"));
    return out;
  }

  if (!st.isDirectory()) return out;

  // Direct state.vscdb inside storageDir (e.g. if user configured globalStorage or a workspace dir)
  addCandidate(path.join(storageDir, "state.vscdb"), path.join(storageDir, "workspace.json"));

  // Standard Cursor User directory layout
  addCandidate(path.join(storageDir, "globalStorage", "state.vscdb"), null);

  const wsRoot = path.join(storageDir, "workspaceStorage");
  if (fs.existsSync(wsRoot)) {
    try {
      const entries = fs.readdirSync(wsRoot, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const wsDir = path.join(wsRoot, ent.name);
        addCandidate(path.join(wsDir, "state.vscdb"), path.join(wsDir, "workspace.json"));
      }
    } catch {
      // Ignore unreadable workspaceStorage dir here.
    }
  }

  return out;
}

function normalizeCursorRole(bubble) {
  if (!bubble || typeof bubble !== "object") return null;
  if (bubble.type === 1 || bubble.type === "user" || bubble.role === "user") return "user";
  if (
    bubble.type === 2 ||
    bubble.type === "ai" ||
    bubble.type === "assistant" ||
    bubble.role === "assistant" ||
    bubble.role === "ai"
  ) {
    return "assistant";
  }
  return null;
}

function extractCursorBubbleText(bubble) {
  if (!bubble || typeof bubble !== "object") return "";
  for (const field of ["text", "rawText", "content", "message"]) {
    const val = bubble[field];
    if (typeof val === "string" && val.trim()) return val;
    if (Array.isArray(val)) {
      const joined = extractTextBlocks(val, { includeToolUse: true }).join("\n");
      if (joined.trim()) return joined;
    }
  }
  return "";
}

function extractCursorProjectFromObj(obj, fallbackProject = null) {
  if (obj && typeof obj === "object") {
    for (const key of ["workspaceUri", "folderUri", "workspace", "folder"]) {
      const parsed = fileUriToProjectPath(obj[key]);
      if (parsed) return parsed;
    }
    const direct = extractProjectFromContainers([obj, obj.metadata, obj.context]);
    if (direct) return direct;
  }
  return fallbackProject;
}

function parseCursorJsonValue(rawValue, { table, key, state }) {
  try {
    const text = typeof rawValue === "string" ? rawValue : Buffer.from(rawValue).toString("utf8");
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    state.parseErrors += 1;
    pushErrorSample(state.errorSamples, {
      type: "parse_error",
      table,
      key,
      error: formatErrorMessage(err, "Invalid JSON"),
    });
    return { ok: false, value: null };
  }
}

function recordCursorConversation(
  state,
  rawSessionId,
  { title = "", project = null, createdAt = null, updatedAt = null, bubbles = [] },
) {
  const sid = String(rawSessionId ?? "").trim();
  if (!sid || !Array.isArray(bubbles) || bubbles.length === 0) {
    state.skippedRows += 1;
    return;
  }
  const resolvedProject = project || state.workspaceProject || null;
  if (resolvedProject && state.isExcluded(resolvedProject)) {
    state.skippedRows += bubbles.length;
    return;
  }

  const normalizedMsgs = [];
  let firstTs = null;
  let lastTs = null;
  let firstUserTitle = "";

  for (let i = 0; i < bubbles.length; i += 1) {
    const b = bubbles[i];
    const role = normalizeCursorRole(b);
    if (!role) {
      state.skippedRows += 1;
      continue;
    }
    const text = stripSystemWrappers(extractCursorBubbleText(b), {
      source: "cursor",
      role,
      stripPrivateTags: state.shouldStripPrivate,
    });
    if (!text) {
      state.skippedRows += 1;
      continue;
    }
    const ts = toIsoAndMs(b.createdAt ?? b.timestamp ?? b.timingInfo?.clientStartTime ?? updatedAt ?? createdAt);
    if (!firstTs) firstTs = ts;
    lastTs = ts;
    if (!firstUserTitle && role === "user") {
      firstUserTitle = sanitizeSingleLine(text).slice(0, 90);
    }
    const bubbleKey =
      (typeof b.bubbleId === "string" && b.bubbleId.trim()) ||
      (typeof b.id === "string" && b.id.trim()) ||
      `b:${i}`;
    normalizedMsgs.push({
      id: `cursor:${sid}:${bubbleKey}`,
      session_id: `cursor:${sid}`,
      source: "cursor",
      role,
      content: text,
      model: role === "assistant" ? (b.modelInfo?.modelName || b.modelType || b.model || null) : null,
      created_at: ts.iso,
      created_at_ms: ts.ms,
    });
  }

  if (normalizedMsgs.length === 0) return;

  const tc = createdAt ? toIsoAndMs(createdAt) : firstTs;
  const tu = updatedAt ? toIsoAndMs(updatedAt) : lastTs;
  const cleanMetaTitle = title
    ? (state.shouldStripPrivate ? stripPrivateTags(title) : title)
    : "";
  const resolvedTitle = sanitizeSingleLine(cleanMetaTitle) || firstUserTitle || sid;

  const fullSessionId = `cursor:${sid}`;
  if (!state.sessionMap.has(fullSessionId)) {
    state.sessionMap.set(fullSessionId, {
      id: fullSessionId,
      source: "cursor",
      title: resolvedTitle,
      project: resolvedProject,
      created_at: tc.iso,
      created_at_ms: tc.ms,
      updated_at: tu.iso,
      updated_at_ms: tu.ms,
    });
  }
  for (const m of normalizedMsgs) {
    if (!state.messageMap.has(m.id)) {
      state.messageMap.set(m.id, m);
    }
  }
}

function loadCursorBubblesByComposer(roDb, state) {
  const bubblesByComposer = new Map();
  const bRows = roDb
    .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'")
    .all();
  for (const row of bRows) {
    const parts = String(row.key || "").split(":");
    if (parts.length < 3) continue;
    const cId = parts[1];
    const bId = parts.slice(2).join(":");
    const parsed = parseCursorJsonValue(row.value, { table: "cursorDiskKV", key: row.key, state });
    if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") continue;
    if (!bubblesByComposer.has(cId)) bubblesByComposer.set(cId, new Map());
    bubblesByComposer.get(cId).set(bId, { bubbleId: bId, ...parsed.value });
  }
  return bubblesByComposer;
}

function extractCursorDiskKvSessions(roDb, state) {
  const composerRows = roDb
    .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
    .all();

  let bubblesByComposer = null;
  const getBubbles = () => {
    if (bubblesByComposer === null) {
      bubblesByComposer = loadCursorBubblesByComposer(roDb, state);
    }
    return bubblesByComposer;
  };

  for (const row of composerRows) {
    const keySid = String(row.key || "").slice("composerData:".length);
    const parsed = parseCursorJsonValue(row.value, { table: "cursorDiskKV", key: row.key, state });
    if (!parsed.ok) continue;
    const doc = parsed.value;
    if (!doc || typeof doc !== "object") {
      state.skippedRows += 1;
      continue;
    }

    const sid = doc.composerId || keySid;
    const project = extractCursorProjectFromObj(doc, state.workspaceProject);
    let bubbles = [];
    if (Array.isArray(doc.conversation) && doc.conversation.length > 0) {
      bubbles = doc.conversation;
    } else if (Array.isArray(doc.fullConversationHeadersOnly) && doc.fullConversationHeadersOnly.length > 0) {
      const byComposer = getBubbles().get(sid);
      if (byComposer) {
        for (const hdr of doc.fullConversationHeadersOnly) {
          const b = byComposer.get(hdr?.bubbleId);
          if (b) bubbles.push(b);
        }
      }
    }

    recordCursorConversation(state, sid, {
      title: doc.name || doc.title || "",
      project,
      createdAt: doc.createdAt ?? null,
      updatedAt: doc.lastUpdatedAt ?? doc.updatedAt ?? null,
      bubbles,
    });
  }
}

function extractCursorItemTableSessions(roDb, state) {
  const itemRows = roDb
    .prepare(
      "SELECT key, value FROM ItemTable WHERE key IN ('workbench.panel.aichat.view.aichat.chatdata', 'composer.composerData')",
    )
    .all();

  for (const row of itemRows) {
    const parsed = parseCursorJsonValue(row.value, { table: "ItemTable", key: row.key, state });
    if (!parsed.ok) continue;
    const doc = parsed.value;
    if (!doc || typeof doc !== "object") {
      state.skippedRows += 1;
      continue;
    }

    if (row.key === "workbench.panel.aichat.view.aichat.chatdata" && Array.isArray(doc.tabs)) {
      for (const tab of doc.tabs) {
        if (!tab || typeof tab !== "object") continue;
        recordCursorConversation(state, tab.tabId || tab.id, {
          title: tab.chatTitle || tab.title || "",
          project: extractCursorProjectFromObj(tab, state.workspaceProject),
          createdAt: tab.createdAt ?? tab.lastSendTime ?? null,
          updatedAt: tab.lastSendTime ?? tab.updatedAt ?? null,
          bubbles: Array.isArray(tab.bubbles) ? tab.bubbles : [],
        });
      }
    } else if (row.key === "composer.composerData" && Array.isArray(doc.allComposers)) {
      for (const comp of doc.allComposers) {
        if (!comp || typeof comp !== "object") continue;
        recordCursorConversation(state, comp.composerId || comp.id, {
          title: comp.name || comp.title || "",
          project: extractCursorProjectFromObj(comp, state.workspaceProject),
          createdAt: comp.createdAt ?? null,
          updatedAt: comp.lastUpdatedAt ?? comp.updatedAt ?? null,
          bubbles: Array.isArray(comp.conversation) ? comp.conversation : [],
        });
      }
    } else {
      state.skippedRows += 1;
    }
  }
}

function extractCursorSessionsFromDb(roDb, { workspaceProject, shouldStripPrivate, isExcluded }) {
  const tables = new Set(
    roDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name),
  );

  const state = {
    workspaceProject,
    shouldStripPrivate,
    isExcluded,
    sessionMap: new Map(),
    messageMap: new Map(),
    errorSamples: [],
    parseErrors: 0,
    skippedRows: 0,
  };

  if (tables.has("cursorDiskKV")) {
    extractCursorDiskKvSessions(roDb, state);
  }
  if (tables.has("ItemTable")) {
    extractCursorItemTableSessions(roDb, state);
  }

  return {
    sessions: [...state.sessionMap.values()],
    messages: [...state.messageMap.values()],
    parseErrors: state.parseErrors,
    skippedRows: state.skippedRows,
    errorSamples: state.errorSamples,
  };
}

function scanCursorDbCandidate(
  candidate,
  dbStates,
  { full, shouldStripPrivate, isExcluded, errorSamples, ioErrorsRef },
) {
  let fp;
  try {
    fp = readDbFingerprints(candidate.dbPath);
  } catch (err) {
    ioErrorsRef.count += 1;
    pushErrorSample(errorSamples, {
      type: "io_error",
      op: "stat",
      path: candidate.dbPath,
      error: formatErrorMessage(err, "statSync failed"),
    });
    return null;
  }

  const dbKey = fp.resolved;
  const prev = dbStates[dbKey];
  const fingerprintsMatch =
    !full &&
    Boolean(prev && typeof prev === "object") &&
    sameStatFingerprint(prev.dbStat, fp.dbStat) &&
    sameStatFingerprint(prev.walStat, fp.walStat);
  if (fingerprintsMatch) return null;

  const workspaceProject = readCursorWorkspaceProject(candidate.workspaceJsonPath);
  try {
    const extracted = withReadonlyDb(candidate.dbPath, (roDb) =>
      extractCursorSessionsFromDb(roDb, { workspaceProject, shouldStripPrivate, isExcluded }),
    );
    return { dbKey, fp, extracted };
  } catch (err) {
    ioErrorsRef.count += 1;
    pushErrorSample(errorSamples, {
      type: "io_error",
      op: "sqlite",
      path: candidate.dbPath,
      error: formatErrorMessage(err, "SQLite read failed"),
    });
    return null;
  }
}

export function collectCursor(cfg, { full = false, ingestBatchFn = ingestBatch } = {}) {
  const emptyTelemetry = {
    filesScanned: 0,
    sessionsUpserted: 0,
    messagesInserted: 0,
    ioErrors: 0,
    parseErrors: 0,
    skippedRows: 0,
    errorSamples: [],
  };
  if (!isEnabled(cfg.sources?.cursor, false)) {
    return { ok: true, skipped: true, reason: "disabled", error: null, ...emptyTelemetry };
  }
  const storageDir = cfg.sources.cursor.storageDir;
  if (!storageDir || !fs.existsSync(storageDir)) {
    return { ok: true, skipped: true, reason: `not found: ${storageDir}`, error: null, ...emptyTelemetry };
  }

  const candidates = discoverCursorDbPaths(storageDir);
  if (candidates.length === 0) {
    return { ok: true, skipped: true, reason: `no state.vscdb found in: ${storageDir}`, error: null, ...emptyTelemetry };
  }

  const shouldStripPrivate = cfg.privacy?.stripPrivateTags !== false;
  const isExcluded = compileProjectMatcher(cfg.privacy?.excludedProjects);

  return withArchiveDb(cfg.archiveDbPath, (archiveDb) => {
    const dbStates = full ? {} : (getMeta(archiveDb, "cursor:cursor") || {});
    const nextDbStates = { ...dbStates };
    const pendingSessions = [];
    const pendingMessages = [];
    const errorSamples = [];
    const ioErrorsRef = { count: 0 };
    let filesScanned = 0;
    let parseErrors = 0;
    let skippedRows = 0;

    for (const candidate of candidates) {
      const scanned = scanCursorDbCandidate(candidate, dbStates, {
        full,
        shouldStripPrivate,
        isExcluded,
        errorSamples,
        ioErrorsRef,
      });
      if (!scanned) continue;

      filesScanned += 1;
      parseErrors += scanned.extracted.parseErrors;
      skippedRows += scanned.extracted.skippedRows;
      for (const s of scanned.extracted.errorSamples) {
        pushErrorSample(errorSamples, { path: candidate.dbPath, ...s });
      }
      for (const s of scanned.extracted.sessions) pendingSessions.push(s);
      for (const m of scanned.extracted.messages) pendingMessages.push(m);
      nextDbStates[scanned.dbKey] = {
        dbStat: scanned.fp.dbStat,
        walStat: scanned.fp.walStat,
      };
    }

    const stats =
      pendingSessions.length > 0 || pendingMessages.length > 0
        ? ingestBatchFn(
            archiveDb,
            { sessions: pendingSessions, messages: pendingMessages },
            { stripPrivateTags: shouldStripPrivate, alreadyCleaned: true },
          )
        : { sessionsUpserted: 0, messagesInserted: 0 };

    if (full || filesScanned > 0) {
      setMeta(archiveDb, "cursor:cursor", nextDbStates);
    }

    return {
      ok: true,
      skipped: false,
      error: null,
      filesScanned,
      sessionsUpserted: stats.sessionsUpserted,
      messagesInserted: stats.messagesInserted,
      ioErrors: ioErrorsRef.count,
      parseErrors,
      skippedRows,
      errorSamples,
    };
  });
}
