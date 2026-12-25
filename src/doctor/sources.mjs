/**
 * Data source diagnostics for Alma, Obelisk, and Antigravity.
 */

import fs from "node:fs";

import { isEnabled } from "../config.mjs";
import { makeCheck } from "./config-view.mjs";
import { probeSqliteReadonly } from "./runtime.mjs";

export function checkAlmaSource(cfg) {
  if (!isEnabled(cfg.sources?.alma, false)) return null;
  const dbPath = cfg.sources.alma.dbPath;
  if (!dbPath || !fs.existsSync(dbPath)) {
    return makeCheck(
      "source.alma",
      "sources",
      "warn",
      `Alma source enabled but database not found: ${dbPath}`,
      {
        path: dbPath,
        remediation: `Set sources.alma.dbPath to your Alma chat_threads.db or set sources.alma.enable=false in "${cfg.configPath}".`,
      },
    );
  }
  try {
    const hasThreads = probeSqliteReadonly(dbPath, (db) => {
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_threads'")
        .get();
      return Boolean(row);
    });
    if (hasThreads) {
      return makeCheck("source.alma", "sources", "pass", `Alma SQLite database is readable: ${dbPath}`, {
        path: dbPath,
      });
    }
    return makeCheck(
      "source.alma",
      "sources",
      "warn",
      `Alma SQLite database is readable but missing chat_threads table: ${dbPath}`,
      {
        path: dbPath,
        remediation: "Verify sources.alma.dbPath points to Alma's chat_threads.db.",
      },
    );
  } catch (err) {
    return makeCheck(
      "source.alma",
      "sources",
      "fail",
      `Alma SQLite database is unreadable or corrupt: ${err?.message || err}`,
      {
        path: dbPath,
        remediation: `Check file permissions or SQLite integrity of "${dbPath}", or disable sources.alma in "${cfg.configPath}".`,
      },
    );
  }
}

export function checkObeliskSource(cfg) {
  if (!isEnabled(cfg.sources?.obelisk, false)) return null;
  const dbPath = cfg.sources.obelisk.dbPath;
  if (!dbPath || !fs.existsSync(dbPath)) {
    return makeCheck(
      "source.obelisk",
      "sources",
      "warn",
      `Obelisk source enabled but database not found: ${dbPath}`,
      {
        path: dbPath,
        remediation: `Set sources.obelisk.dbPath or set sources.obelisk.enable=false in "${cfg.configPath}".`,
      },
    );
  }
  try {
    probeSqliteReadonly(dbPath, (db) => {
      db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    });
    return makeCheck("source.obelisk", "sources", "pass", `Obelisk SQLite database is readable: ${dbPath}`, {
      path: dbPath,
    });
  } catch (err) {
    return makeCheck(
      "source.obelisk",
      "sources",
      "fail",
      `Obelisk SQLite database is unreadable or corrupt: ${err?.message || err}`,
      {
        path: dbPath,
        remediation: `Check file permissions or SQLite integrity of "${dbPath}", or disable sources.obelisk in "${cfg.configPath}".`,
      },
    );
  }
}

export function checkAntigravitySource(cfg) {
  if (!isEnabled(cfg.sources?.antigravity, false)) return null;
  const brainDir = cfg.sources.antigravity.brainDir;
  if (!brainDir || !fs.existsSync(brainDir)) {
    return makeCheck(
      "source.antigravity",
      "sources",
      "warn",
      `Antigravity source enabled but brain directory not found: ${brainDir}`,
      {
        path: brainDir,
        remediation: `Set sources.antigravity.brainDir or set sources.antigravity.enable=false in "${cfg.configPath}".`,
      },
    );
  }
  try {
    const st = fs.statSync(brainDir);
    if (!st.isDirectory()) {
      throw new Error("path is not a directory");
    }
    fs.accessSync(brainDir, fs.constants.R_OK);
    return makeCheck(
      "source.antigravity",
      "sources",
      "pass",
      `Antigravity brain directory is readable: ${brainDir}`,
      { path: brainDir },
    );
  } catch (err) {
    return makeCheck(
      "source.antigravity",
      "sources",
      "fail",
      `Antigravity brain directory is unreadable: ${err?.message || err}`,
      {
        path: brainDir,
        remediation: `Ensure "${brainDir}" is a readable directory or disable sources.antigravity in "${cfg.configPath}".`,
      },
    );
  }
}

export function checkSources(cfg) {
  return [checkAlmaSource(cfg), checkObeliskSource(cfg), checkAntigravitySource(cfg)].filter(Boolean);
}
