/**
 * Unified MCP JSON reading, plain-object `mcpServers` validation,
 * read-only inspection, writing, and entry removal.
 */

import fs from "node:fs";

import { atomicWriteText, existingFileMode } from "../utils.mjs";

export function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function getValidMcpServers(doc) {
  return isPlainObject(doc?.mcpServers) ? doc.mcpServers : null;
}

function makeInvalidMcpJsonError(jsonPath, reason, cause) {
  const wrapped = new Error(`Failed to parse MCP JSON at ${jsonPath}: ${reason}`, cause ? { cause } : undefined);
  wrapped.code = "ERR_INVALID_MCP_JSON";
  wrapped.filePath = jsonPath;
  wrapped.reason = reason;
  return wrapped;
}

function parseMcpJsonText(raw) {
  if (!raw) return { ok: true, empty: true, doc: { mcpServers: {} } };
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      kind: "invalid_json",
      reason: err instanceof Error ? err.message : String(err),
      cause: err,
    };
  }
  if (!isPlainObject(doc)) {
    return { ok: false, kind: "invalid_root", reason: "root JSON value must be an object" };
  }
  return { ok: true, empty: false, doc };
}

export function readMcpJson(jsonPath) {
  if (!fs.existsSync(jsonPath)) return { mcpServers: {} };
  const raw = fs.readFileSync(jsonPath, "utf8").trim();
  const parsed = parseMcpJsonText(raw);
  if (!parsed.ok) {
    throw makeInvalidMcpJsonError(jsonPath, parsed.reason, parsed.cause);
  }
  return parsed.doc;
}

/**
 * Strictly read-only inspection of an MCP JSON config file for `doctor`.
 * Shares root-object and non-array `mcpServers` validation with `readMcpJson`.
 */
export function inspectMcpJson(jsonPath, serverName) {
  if (!jsonPath || !fs.existsSync(jsonPath)) {
    return { status: "missing" };
  }
  let raw;
  try {
    raw = fs.readFileSync(jsonPath, "utf8").trim();
  } catch (err) {
    return { status: "unreadable", error: err instanceof Error ? err.message : String(err) };
  }
  const parsed = parseMcpJsonText(raw);
  if (!parsed.ok) {
    return { status: parsed.kind, error: parsed.reason };
  }
  if (parsed.empty) {
    return { status: "empty" };
  }
  const servers = getValidMcpServers(parsed.doc);
  const server =
    servers && Object.prototype.hasOwnProperty.call(servers, serverName) ? servers[serverName] : null;
  if (!isPlainObject(server) || !server.command) {
    return {
      status: "missing_server",
      invalidMcpServers: parsed.doc.mcpServers !== undefined && servers === null,
    };
  }
  return { status: "ok", server };
}

export function upsertMcpJson(jsonPath, serverName, entry, { removeKeys = [], dryRun = false } = {}) {
  const exists = fs.existsSync(jsonPath);
  const doc = readMcpJson(jsonPath);
  const existingServers = getValidMcpServers(doc);
  const servers = existingServers ? { ...existingServers } : {};
  const removedKeys = [];
  for (const key of removeKeys) {
    if (key !== serverName && Object.prototype.hasOwnProperty.call(servers, key)) {
      delete servers[key];
      removedKeys.push(key);
    }
  }
  const prev = servers[serverName];
  if (existingServers && removedKeys.length === 0 && JSON.stringify(prev) === JSON.stringify(entry)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return {
      path: jsonPath,
      changed: true,
      dryRun: true,
      action: exists ? "update" : "create",
      serverName,
      ...(removedKeys.length > 0 ? { removedKeys } : {}),
    };
  }
  servers[serverName] = entry;
  doc.mcpServers = servers;
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(doc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, ...(removedKeys.length > 0 ? { removedKeys } : {}) };
}

export function removeMcpJsonEntry(jsonPath, serverName, { dryRun = false } = {}) {
  if (!fs.existsSync(jsonPath)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "absent" } : {}) };
  }
  const doc = readMcpJson(jsonPath);
  const existingServers = getValidMcpServers(doc);
  if (!existingServers || !Object.prototype.hasOwnProperty.call(existingServers, serverName)) {
    return { path: jsonPath, changed: false, ...(dryRun ? { dryRun: true, action: "unchanged" } : {}) };
  }
  if (dryRun) {
    return { path: jsonPath, changed: true, dryRun: true, action: "remove", serverName };
  }
  const servers = { ...existingServers };
  delete servers[serverName];
  doc.mcpServers = servers;
  const mode = existingFileMode(jsonPath);
  atomicWriteText(jsonPath, `${JSON.stringify(doc, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  return { path: jsonPath, changed: true, removed: true };
}
