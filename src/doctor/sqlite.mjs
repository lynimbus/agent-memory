/**
 * Shared diagnostic check builder and strictly read-only SQLite/archive probes.
 */

import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { isEnabled } from "../config.mjs";
import { inspectExplicitMemoriesBudget } from "../explicit.mjs";
import { withReadonlyDb } from "../store.mjs";

const FTS_PROBE_TERM = "agent_memory_fts_probe";

export function makeCheck(id, category, status, message, extra = {}) {
  return {
    id,
    category,
    status,
    message,
    ...extra,
  };
}

function toSqliteImmutableUri(filePath) {
  const encoded = encodeURI(filePath).replaceAll("?", "%3F").replaceAll("#", "%23");
  return `file:${encoded}?mode=ro&immutable=1`;
}

export function probeSqliteReadonly(dbPath, fn) {
  const resolved = fs.realpathSync(dbPath);
  if (!fs.existsSync(`${resolved}-wal`)) {
    const db = new DatabaseSync(toSqliteImmutableUri(resolved), { readOnly: true, timeout: 5000 });
    try {
      db.exec("PRAGMA query_only = ON;");
      db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  return withReadonlyDb(dbPath, fn);
}

export function runQuickCheck(db) {
  const rows = db.prepare("PRAGMA quick_check").all();
  const values = rows
    .map((row) => String(row?.quick_check ?? Object.values(row || {})[0] ?? "").trim())
    .filter(Boolean);
  if (values.length === 1 && values[0].toLowerCase() === "ok") {
    return { ok: true, details: "ok" };
  }
  return {
    ok: false,
    details: values.join("; ") || "PRAGMA quick_check returned unexpected result",
  };
}

function buildArchiveInspectResult({
  exists,
  quickCheckOk,
  hasCoreTables,
  ftsDrifted,
  status,
  message,
  archiveDbPath,
  remediation = null,
}) {
  return {
    exists,
    quickCheckOk,
    hasCoreTables,
    ftsDrifted,
    check: makeCheck("storage.archiveDb", "storage", status, message, {
      path: archiveDbPath,
      ...(remediation ? { remediation } : {}),
    }),
  };
}

function checkFtsTable(db, tableSet, { ftsTable, countTable, expectedCount, expectedLabel }) {
  const issues = [];
  if (!tableSet.has(ftsTable)) {
    issues.push(`missing ${ftsTable} virtual table`);
    return issues;
  }

  const indexedCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${countTable}`).get()?.c ?? 0);
  if (indexedCount !== expectedCount) {
    issues.push(
      `${ftsTable} row count mismatch (${indexedCount} indexed vs ${expectedCount} ${expectedLabel})`,
    );
  }

  try {
    db.prepare(`SELECT rowid FROM ${ftsTable} WHERE ${ftsTable} MATCH ? LIMIT 1`).get(
      FTS_PROBE_TERM,
    );
  } catch (err) {
    issues.push(`${ftsTable} MATCH probe failed: ${err?.message || err}`);
  }
  return issues;
}

export function inspectArchiveDb(archiveDbPath) {
  if (!archiveDbPath || !fs.existsSync(archiveDbPath)) {
    return buildArchiveInspectResult({
      exists: false,
      quickCheckOk: false,
      hasCoreTables: false,
      ftsDrifted: false,
      status: "warn",
      message: `archive.sqlite not initialized yet: ${archiveDbPath}`,
      archiveDbPath,
      remediation: "agent-memory archive",
    });
  }

  try {
    const info = probeSqliteReadonly(archiveDbPath, (db) => {
      const quickCheck = runQuickCheck(db);
      if (!quickCheck.ok) {
        return { quickCheckOk: false, quickCheckDetails: quickCheck.details };
      }

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      const tableSet = new Set(tables);
      const hasCoreTables = tableSet.has("sessions") && tableSet.has("messages");
      if (!hasCoreTables) {
        return { quickCheckOk: true, hasCoreTables: false };
      }

      const sessionCount = Number(db.prepare("SELECT COUNT(*) AS c FROM sessions").get()?.c ?? 0);
      const messageCount = Number(db.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0);
      const activeExplicitCount = tableSet.has("explicit_memories")
        ? Number(
            db
              .prepare("SELECT COUNT(*) AS c FROM explicit_memories WHERE status = 'active'")
              .get()?.c ?? 0,
          )
        : 0;

      // Verify FTS5 indexes using strictly read-only queries (never run FTS5
      // `integrity-check` under `PRAGMA query_only = ON` because SQLite treats
      // it as a write statement).
      const ftsIssues = [
        ...checkFtsTable(db, tableSet, {
          ftsTable: "messages_fts",
          countTable: tableSet.has("messages_fts_docsize") ? "messages_fts_docsize" : "messages_fts",
          expectedCount: messageCount,
          expectedLabel: "messages",
        }),
        ...checkFtsTable(db, tableSet, {
          ftsTable: "explicit_memories_fts",
          countTable: "explicit_memories_fts",
          expectedCount: activeExplicitCount,
          expectedLabel: "active explicit_memories",
        }),
      ];

      return {
        quickCheckOk: true,
        hasCoreTables: true,
        sessionCount,
        messageCount,
        ftsIssues,
      };
    });

    if (!info.quickCheckOk) {
      return buildArchiveInspectResult({
        exists: true,
        quickCheckOk: false,
        hasCoreTables: false,
        ftsDrifted: false,
        status: "fail",
        message: `archive.sqlite failed PRAGMA quick_check: ${info.quickCheckDetails}`,
        archiveDbPath,
        remediation: `Inspect or back up "${archiveDbPath}" and re-run \`agent-memory archive --full\`.`,
      });
    }

    if (!info.hasCoreTables) {
      return buildArchiveInspectResult({
        exists: true,
        quickCheckOk: true,
        hasCoreTables: false,
        ftsDrifted: false,
        status: "warn",
        message: `archive.sqlite is readable but schema is not initialized: ${archiveDbPath}`,
        archiveDbPath,
        remediation: "agent-memory archive",
      });
    }

    if (info.ftsIssues.length > 0) {
      return buildArchiveInspectResult({
        exists: true,
        quickCheckOk: true,
        hasCoreTables: true,
        ftsDrifted: true,
        status: "fail",
        message: `archive.sqlite FTS5 index error: ${info.ftsIssues.join("; ")}`,
        archiveDbPath,
        remediation: "agent-memory doctor --fix",
      });
    }

    return buildArchiveInspectResult({
      exists: true,
      quickCheckOk: true,
      hasCoreTables: true,
      ftsDrifted: false,
      status: "pass",
      message: `archive.sqlite is readable (${info.sessionCount} sessions, ${info.messageCount} messages, quick_check ok, FTS5 ok)`,
      archiveDbPath,
    });
  } catch (err) {
    return buildArchiveInspectResult({
      exists: true,
      quickCheckOk: false,
      hasCoreTables: false,
      ftsDrifted: false,
      status: "fail",
      message: `archive.sqlite is unreadable or corrupt: ${err?.message || err}`,
      archiveDbPath,
      remediation: `Inspect or back up "${archiveDbPath}" and re-run \`agent-memory archive --full\`.`,
    });
  }
}

export function checkArchiveDb(archiveDbPath) {
  return inspectArchiveDb(archiveDbPath).check;
}

export function checkExplicitMemoriesBudget(cfg) {
  if (!isEnabled(cfg?.explicitMemories, true)) return null;
  if (!cfg?.archiveDbPath || !fs.existsSync(cfg.archiveDbPath)) return null;
  try {
    const active = probeSqliteReadonly(cfg.archiveDbPath, (db) => {
      const table = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'explicit_memories'")
        .get();
      if (!table) return [];
      return db
        .prepare(
          "SELECT id, content, category, project, created_at, updated_at FROM explicit_memories WHERE status = 'active' ORDER BY updated_at_ms DESC, id DESC LIMIT 200",
        )
        .all();
    });
    const budget = inspectExplicitMemoriesBudget(cfg, active);
    if (budget.totalCount === 0) return null;
    const details = {
      totalCount: budget.totalCount,
      shownCount: budget.shownCount,
      omittedCount: budget.omittedCount,
      usedChars: budget.usedChars,
      maxTotalChars: budget.maxTotalChars,
    };
    if (budget.omittedCount > 0) {
      return makeCheck(
        "explicit.budget",
        "storage",
        "warn",
        `Pinned explicit memories overflowed explicitMemories.maxTotalChars (${budget.maxTotalChars}): ${budget.shownCount}/${budget.totalCount} shown, ${budget.omittedCount} omitted`,
        {
          ...details,
          remediation:
            "Increase explicitMemories.maxTotalChars or consolidate/forget stale pinned memories with `agent-memory forget`.",
        },
      );
    }
    return makeCheck(
      "explicit.budget",
      "storage",
      "pass",
      `Pinned explicit memories fit within budget (${budget.usedChars}/${budget.maxTotalChars} chars, ${budget.totalCount} active)`,
      details,
    );
  } catch {
    return null;
  }
}
