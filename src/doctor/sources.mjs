/**
 * Read-only diagnostic probes for configured conversation sources.
 */

import fs from "node:fs";

import { discoverCursorDbPaths } from "../collectors.mjs";
import { isEnabled } from "../config.mjs";
import { makeCheck, probeSqliteReadonly, runQuickCheck } from "./sqlite.mjs";

function checkSqliteSource(
  cfg,
  {
    id,
    label,
    sourceKey,
    dbPath,
    missingMessage,
    missingRemediation,
    requiredTable = null,
    missingTableRemediation = null,
  },
) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return makeCheck(id, "sources", "warn", missingMessage, {
      path: dbPath,
      remediation: missingRemediation,
    });
  }

  try {
    const info = probeSqliteReadonly(dbPath, (db) => {
      const quickCheck = runQuickCheck(db);
      if (!quickCheck.ok) {
        return { quickCheckOk: false, quickCheckDetails: quickCheck.details, hasRequiredTable: false };
      }
      if (requiredTable) {
        const row = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(requiredTable);
        return { quickCheckOk: true, hasRequiredTable: Boolean(row) };
      }
      db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
      return { quickCheckOk: true, hasRequiredTable: true };
    });

    if (!info.quickCheckOk) {
      return makeCheck(
        id,
        "sources",
        "fail",
        `${label} SQLite database failed PRAGMA quick_check: ${info.quickCheckDetails}`,
        {
          path: dbPath,
          remediation: `Check SQLite integrity of "${dbPath}", or disable sources.${sourceKey} in "${cfg.configPath}".`,
        },
      );
    }

    if (requiredTable && !info.hasRequiredTable) {
      return makeCheck(
        id,
        "sources",
        "warn",
        `${label} SQLite database is readable but missing ${requiredTable} table: ${dbPath}`,
        {
          path: dbPath,
          remediation: missingTableRemediation,
        },
      );
    }

    return makeCheck(
      id,
      "sources",
      "pass",
      `${label} SQLite database is readable (quick_check ok): ${dbPath}`,
      { path: dbPath },
    );
  } catch (err) {
    return makeCheck(
      id,
      "sources",
      "fail",
      `${label} SQLite database is unreadable or corrupt: ${err?.message || err}`,
      {
        path: dbPath,
        remediation: `Check file permissions or SQLite integrity of "${dbPath}", or disable sources.${sourceKey} in "${cfg.configPath}".`,
      },
    );
  }
}

function checkReadableDirSource(cfg, { id, label, sourceKey, dirProp, dirLabel, dirPath }) {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return makeCheck(
      id,
      "sources",
      "warn",
      `${label} source enabled but ${dirLabel} not found: ${dirPath}`,
      {
        path: dirPath,
        remediation: `Set sources.${sourceKey}.${dirProp} or set sources.${sourceKey}.enable=false in "${cfg.configPath}".`,
      },
    );
  }

  try {
    const st = fs.statSync(dirPath);
    if (!st.isDirectory()) {
      throw new Error("path is not a directory");
    }
    fs.accessSync(dirPath, fs.constants.R_OK);
    return makeCheck(id, "sources", "pass", `${label} ${dirLabel} is readable: ${dirPath}`, {
      path: dirPath,
    });
  } catch (err) {
    return makeCheck(
      id,
      "sources",
      "fail",
      `${label} ${dirLabel} is unreadable: ${err?.message || err}`,
      {
        path: dirPath,
        remediation: `Ensure "${dirPath}" is a readable directory or disable sources.${sourceKey} in "${cfg.configPath}".`,
      },
    );
  }
}

function checkCursorSource(cfg) {
  const storageDir = cfg.sources.cursor.storageDir;
  if (!storageDir || !fs.existsSync(storageDir)) {
    return makeCheck(
      "source.cursor",
      "sources",
      "warn",
      `Cursor source enabled but storage path not found: ${storageDir}`,
      {
        path: storageDir,
        remediation: `Set sources.cursor.storageDir or set sources.cursor.enable=false in "${cfg.configPath}".`,
      },
    );
  }

  try {
    fs.accessSync(storageDir, fs.constants.R_OK);
    const dbs = discoverCursorDbPaths(storageDir);
    if (dbs.length === 0) {
      return makeCheck(
        "source.cursor",
        "sources",
        "warn",
        `Cursor storage path is readable but no state.vscdb found: ${storageDir}`,
        {
          path: storageDir,
          remediation: `Verify sources.cursor.storageDir points to Cursor's User storage directory or state.vscdb.`,
        },
      );
    }
    for (const entry of dbs) {
      probeSqliteReadonly(entry.dbPath, (db) => {
        db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
      });
    }
    return makeCheck(
      "source.cursor",
      "sources",
      "pass",
      `Cursor storage is readable (${dbs.length} SQLite database${dbs.length === 1 ? "" : "s"}): ${storageDir}`,
      { path: storageDir },
    );
  } catch (err) {
    return makeCheck(
      "source.cursor",
      "sources",
      "fail",
      `Cursor storage is unreadable or corrupt: ${err?.message || err}`,
      {
        path: storageDir,
        remediation: `Check read permissions or SQLite integrity under "${storageDir}", or disable sources.cursor in "${cfg.configPath}".`,
      },
    );
  }
}

export function checkSources(cfg) {
  const checks = [];

  if (isEnabled(cfg.sources?.alma, false)) {
    const dbPath = cfg.sources.alma.dbPath;
    checks.push(
      checkSqliteSource(cfg, {
        id: "source.alma",
        label: "Alma",
        sourceKey: "alma",
        dbPath,
        missingMessage: `Alma source enabled but database not found: ${dbPath}`,
        missingRemediation: `Set sources.alma.dbPath to your Alma chat_threads.db or set sources.alma.enable=false in "${cfg.configPath}".`,
        requiredTable: "chat_threads",
        missingTableRemediation: `Verify sources.alma.dbPath points to Alma's chat_threads.db.`,
      }),
    );
  }

  if (isEnabled(cfg.sources?.obelisk, false)) {
    const dbPath = cfg.sources.obelisk.dbPath;
    checks.push(
      checkSqliteSource(cfg, {
        id: "source.obelisk",
        label: "Obelisk",
        sourceKey: "obelisk",
        dbPath,
        missingMessage: `Obelisk optional federation enabled but database not found: ${dbPath}`,
        missingRemediation: `Obelisk is optional. Set sources.obelisk.dbPath or set sources.obelisk.enable=false in "${cfg.configPath}".`,
      }),
    );
  }

  if (isEnabled(cfg.sources?.antigravity, false)) {
    checks.push(
      checkReadableDirSource(cfg, {
        id: "source.antigravity",
        label: "Antigravity",
        sourceKey: "antigravity",
        dirProp: "brainDir",
        dirLabel: "brain directory",
        dirPath: cfg.sources.antigravity.brainDir,
      }),
    );
  }

  if (isEnabled(cfg.sources?.claude, false)) {
    checks.push(
      checkReadableDirSource(cfg, {
        id: "source.claude",
        label: "Claude Code",
        sourceKey: "claude",
        dirProp: "projectsDir",
        dirLabel: "projects directory",
        dirPath: cfg.sources.claude.projectsDir,
      }),
    );
  }

  if (isEnabled(cfg.sources?.codex, false)) {
    checks.push(
      checkReadableDirSource(cfg, {
        id: "source.codex",
        label: "Codex CLI",
        sourceKey: "codex",
        dirProp: "sessionsDir",
        dirLabel: "sessions directory",
        dirPath: cfg.sources.codex.sessionsDir,
      }),
    );
  }

  if (isEnabled(cfg.sources?.cursor, false)) {
    checks.push(checkCursorSource(cfg));
  }

  return checks;
}
