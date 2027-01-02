/**
 * Independent SQLite storage layer for personal lifelog data (<dataDir>/lifelog.sqlite).
 * Physically isolated from archive.sqlite so raw lifelog facts never pollute chat L0/L1/L2 memory.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { runSqlInWorker, SQL_LIMITS, validateReadonlySql } from "../store/sql.mjs";
import { safeChmodSync } from "../utils.mjs";

export const LIFELOG_SCHEMA_VERSION = "1";

export const LIFELOG_TABLES = Object.freeze([
  "lifelog_meta",
  "sleep_sessions",
  "health_samples",
  "daily_health_summaries",
  "workouts",
  "desktop_sessions",
  "browser_visits",
]);

export function formatLocalDate(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function isValidDateString(dateStr) {
  return typeof dateStr === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
}

export function parseDateToRangeMs(dateStr) {
  if (!isValidDateString(dateStr)) {
    throw new Error(`Invalid date "${dateStr}": expected YYYY-MM-DD`);
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  const end = new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  return { startMs: start, endMs: end };
}

function initLifelogSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS lifelog_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sleep_sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      date TEXT NOT NULL,
      start_at TEXT NOT NULL,
      start_at_ms INTEGER NOT NULL,
      end_at TEXT NOT NULL,
      end_at_ms INTEGER NOT NULL,
      duration_minutes INTEGER NOT NULL,
      asleep_minutes INTEGER NOT NULL,
      awake_minutes INTEGER NOT NULL DEFAULT 0,
      deep_minutes INTEGER,
      light_minutes INTEGER,
      rem_minutes INTEGER,
      score INTEGER,
      is_nap INTEGER NOT NULL DEFAULT 0,
      stages_json TEXT,
      raw_json TEXT,
      ingested_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sleep_date_source ON sleep_sessions (date, source);
    CREATE INDEX IF NOT EXISTS idx_sleep_start_ms ON sleep_sessions (start_at_ms);

    CREATE TABLE IF NOT EXISTS health_samples (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      metric TEXT NOT NULL,
      date TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL,
      value REAL NOT NULL,
      unit TEXT NOT NULL,
      sub_type TEXT,
      meta_json TEXT,
      ingested_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_health_date_metric_source ON health_samples (date, metric, source);
    CREATE INDEX IF NOT EXISTS idx_health_metric_ms ON health_samples (metric, recorded_at_ms);

    CREATE TABLE IF NOT EXISTS daily_health_summaries (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      date TEXT NOT NULL,
      steps INTEGER,
      distance_m REAL,
      calories_kcal REAL,
      active_stand_hours INTEGER,
      resting_hr_bpm REAL,
      avg_hr_bpm REAL,
      min_hr_bpm REAL,
      max_hr_bpm REAL,
      avg_spo2_pct REAL,
      avg_stress REAL,
      avg_hrv_ms REAL,
      meta_json TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_daily_health_date_source ON daily_health_summaries (date, source);

    CREATE TABLE IF NOT EXISTS workouts (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      date TEXT NOT NULL,
      sport_type TEXT NOT NULL,
      start_at TEXT NOT NULL,
      start_at_ms INTEGER NOT NULL,
      end_at TEXT NOT NULL,
      end_at_ms INTEGER NOT NULL,
      duration_seconds INTEGER NOT NULL,
      calories_kcal REAL,
      distance_m REAL,
      avg_hr_bpm REAL,
      max_hr_bpm REAL,
      meta_json TEXT,
      ingested_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workouts_date_source ON workouts (date, source);
    CREATE INDEX IF NOT EXISTS idx_workouts_start_ms ON workouts (start_at_ms);

    CREATE TABLE IF NOT EXISTS desktop_sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'desktop',
      date TEXT NOT NULL,
      app_id TEXT NOT NULL,
      window_title TEXT,
      state TEXT NOT NULL DEFAULT 'active',
      start_at TEXT NOT NULL,
      start_at_ms INTEGER NOT NULL,
      end_at TEXT NOT NULL,
      end_at_ms INTEGER NOT NULL,
      duration_seconds INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_desktop_date_app ON desktop_sessions (date, app_id);
    CREATE INDEX IF NOT EXISTS idx_desktop_start_ms ON desktop_sessions (start_at_ms);

    CREATE TABLE IF NOT EXISTS browser_visits (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'browser',
      browser TEXT NOT NULL,
      profile TEXT NOT NULL,
      date TEXT NOT NULL,
      visited_at TEXT NOT NULL,
      visited_at_ms INTEGER NOT NULL,
      domain TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT,
      duration_seconds INTEGER,
      ingested_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_browser_date_domain ON browser_visits (date, domain);
    CREATE INDEX IF NOT EXISTS idx_browser_visited_ms ON browser_visits (visited_at_ms);
  `);

  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO lifelog_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run("schema_version", LIFELOG_SCHEMA_VERSION, now);
}

export function openLifelogDb(dbPath, { readOnly = false } = {}) {
  if (readOnly) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    db.exec("PRAGMA busy_timeout = 5000;");
    return db;
  }
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmodSync(dir, 0o700);
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  initLifelogSchema(db);
  safeChmodSync(dbPath, 0o600);
  return db;
}

export function withLifelogDb(dbPath, fn, { readOnly = false } = {}) {
  if (readOnly && (!dbPath || !fs.existsSync(dbPath))) {
    return null;
  }
  const db = openLifelogDb(dbPath, { readOnly });
  try {
    return fn(db);
  } finally {
    try { db.close(); } catch {}
  }
}

export function getMeta(db, key) {
  const row = db.prepare("SELECT value FROM lifelog_meta WHERE key = ?").get(key);
  return row ? String(row.value) : null;
}

export function setMeta(db, key, value) {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO lifelog_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, String(value), now);
}

export function hasSleepStages(row) {
  if (!row || typeof row !== "object") return false;
  if (
    (Number(row.deep_minutes) || 0) > 0 ||
    (Number(row.light_minutes) || 0) > 0 ||
    (Number(row.rem_minutes) || 0) > 0
  ) {
    return true;
  }
  return hasNonAwakeStagesJson(row);
}

function hasNonAwakeStagesJson(row) {
  const rawStages = row?.stages_json;
  if (typeof rawStages !== "string" || rawStages.trim().length === 0) return false;
  try {
    const parsed = JSON.parse(rawStages);
    if (!Array.isArray(parsed)) return false;
    return parsed.some((seg) => {
      const st = String(seg?.stage || "").trim().toLowerCase();
      return Boolean(st && st !== "awake");
    });
  } catch {
    return false;
  }
}

function countPopulatedStageMetrics(row) {
  let count = 0;
  if ((Number(row?.deep_minutes) || 0) > 0) count += 1;
  if ((Number(row?.light_minutes) || 0) > 0) count += 1;
  if ((Number(row?.rem_minutes) || 0) > 0) count += 1;
  return count;
}

function compareSleepQualityDesc(a, b) {
  const aStaged = hasSleepStages(a) ? 1 : 0;
  const bStaged = hasSleepStages(b) ? 1 : 0;
  if (aStaged !== bStaged) return bStaged - aStaged;

  const aMetrics = countPopulatedStageMetrics(a);
  const bMetrics = countPopulatedStageMetrics(b);
  if (aMetrics !== bMetrics) return bMetrics - aMetrics;

  const aStagesJson = hasNonAwakeStagesJson(a) ? 1 : 0;
  const bStagesJson = hasNonAwakeStagesJson(b) ? 1 : 0;
  if (aStagesJson !== bStagesJson) return bStagesJson - aStagesJson;

  const aScore = a?.score !== null && a?.score !== undefined && Number.isFinite(Number(a.score)) ? 1 : 0;
  const bScore = b?.score !== null && b?.score !== undefined && Number.isFinite(Number(b.score)) ? 1 : 0;
  if (aScore !== bScore) return bScore - aScore;

  const aAsleep = Number(a?.asleep_minutes) || 0;
  const bAsleep = Number(b?.asleep_minutes) || 0;
  if (aAsleep !== bAsleep) return bAsleep - aAsleep;

  const aSpan = Math.max(0, (Number(a?.end_at_ms) || 0) - (Number(a?.start_at_ms) || 0));
  const bSpan = Math.max(0, (Number(b?.end_at_ms) || 0) - (Number(b?.start_at_ms) || 0));
  if (aSpan !== bSpan) return bSpan - aSpan;

  return String(a?.id || "").localeCompare(String(b?.id || ""));
}

function areSleepSessionsOverlapping(a, b, minOverlapRatio = 0.5) {
  const aStart = Number(a?.start_at_ms);
  const aEnd = Number(a?.end_at_ms);
  const bStart = Number(b?.start_at_ms);
  const bEnd = Number(b?.end_at_ms);
  if (!Number.isFinite(aStart) || !Number.isFinite(aEnd) || !Number.isFinite(bStart) || !Number.isFinite(bEnd)) {
    return false;
  }
  const aDur = aEnd - aStart;
  const bDur = bEnd - bStart;
  if (aDur <= 0 || bDur <= 0) return false;
  const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
  if (overlap <= 0) return false;
  const shorter = Math.min(aDur, bDur);
  return overlap / shorter >= minOverlapRatio;
}

function partitionOverlappingSleepSessions(rows, { minOverlapRatio = 0.5, order = "asc" } = {}) {
  if (!Array.isArray(rows) || rows.length <= 1) {
    return { kept: Array.isArray(rows) ? [...rows] : [], dropped: [] };
  }
  const bySource = new Map();
  for (const row of rows) {
    const key = String(row?.source || "");
    let list = bySource.get(key);
    if (!list) {
      list = [];
      bySource.set(key, list);
    }
    list.push(row);
  }

  const kept = [];
  const dropped = [];
  for (const group of bySource.values()) {
    const ranked = [...group].sort(compareSleepQualityDesc);
    const groupKept = [];
    for (const candidate of ranked) {
      if (groupKept.some((existing) => areSleepSessionsOverlapping(candidate, existing, minOverlapRatio))) {
        dropped.push(candidate);
      } else {
        groupKept.push(candidate);
      }
    }
    kept.push(...groupKept);
  }

  kept.sort((a, b) => {
    const diff = (Number(a?.start_at_ms) || 0) - (Number(b?.start_at_ms) || 0);
    if (diff !== 0) return order === "desc" ? -diff : diff;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
  return { kept, dropped };
}

export function deduplicateOverlappingSleepSessions(rows, opts = {}) {
  return partitionOverlappingSleepSessions(rows, opts).kept;
}

export function pruneOverlappingSleepSessions(db, { source = null, minStartMs = null, maxEndMs = null } = {}) {
  const clauses = [];
  const params = [];
  if (source) {
    clauses.push("source = ?");
    params.push(String(source));
  }
  if (Number.isFinite(minStartMs)) {
    clauses.push("end_at_ms >= ?");
    params.push(Number(minStartMs));
  }
  if (Number.isFinite(maxEndMs)) {
    clauses.push("start_at_ms <= ?");
    params.push(Number(maxEndMs));
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT id, source, start_at_ms, end_at_ms, duration_minutes, asleep_minutes, deep_minutes, light_minutes, rem_minutes, score, stages_json FROM sleep_sessions ${where}`,
    )
    .all(...params);
  const { dropped } = partitionOverlappingSleepSessions(rows);
  if (dropped.length === 0) return 0;
  const delStmt = db.prepare("DELETE FROM sleep_sessions WHERE id = ?");
  for (const r of dropped) {
    delStmt.run(r.id);
  }
  return dropped.length;
}

export function upsertSleepSessions(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const deduped = deduplicateOverlappingSleepSessions(rows);
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO sleep_sessions (
      id, source, date, start_at, start_at_ms, end_at, end_at_ms,
      duration_minutes, asleep_minutes, awake_minutes,
      deep_minutes, light_minutes, rem_minutes, score, is_nap,
      stages_json, raw_json, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      date = excluded.date,
      start_at = excluded.start_at,
      start_at_ms = excluded.start_at_ms,
      end_at = excluded.end_at,
      end_at_ms = excluded.end_at_ms,
      duration_minutes = excluded.duration_minutes,
      asleep_minutes = excluded.asleep_minutes,
      awake_minutes = excluded.awake_minutes,
      deep_minutes = excluded.deep_minutes,
      light_minutes = excluded.light_minutes,
      rem_minutes = excluded.rem_minutes,
      score = excluded.score,
      is_nap = excluded.is_nap,
      stages_json = excluded.stages_json,
      raw_json = excluded.raw_json,
      ingested_at = excluded.ingested_at
  `);
  const sourceBounds = new Map();
  db.exec("BEGIN");
  try {
    for (const r of deduped) {
      stmt.run(
        r.id,
        r.source,
        r.date,
        r.start_at,
        r.start_at_ms,
        r.end_at,
        r.end_at_ms,
        r.duration_minutes,
        r.asleep_minutes,
        r.awake_minutes ?? 0,
        r.deep_minutes ?? null,
        r.light_minutes ?? null,
        r.rem_minutes ?? null,
        r.score ?? null,
        r.is_nap ? 1 : 0,
        r.stages_json ?? null,
        r.raw_json ?? null,
        r.ingested_at ?? now,
      );
      const src = String(r.source || "");
      const sMs = Number(r.start_at_ms);
      const eMs = Number(r.end_at_ms);
      if (src && Number.isFinite(sMs) && Number.isFinite(eMs)) {
        const b = sourceBounds.get(src);
        if (!b) {
          sourceBounds.set(src, { minStartMs: sMs, maxEndMs: eMs });
        } else {
          if (sMs < b.minStartMs) b.minStartMs = sMs;
          if (eMs > b.maxEndMs) b.maxEndMs = eMs;
        }
      }
    }
    const padMs = 24 * 60 * 60 * 1000;
    for (const [src, b] of sourceBounds.entries()) {
      pruneOverlappingSleepSessions(db, {
        source: src,
        minStartMs: b.minStartMs - padMs,
        maxEndMs: b.maxEndMs + padMs,
      });
    }
    db.exec("COMMIT");
    return deduped.length;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function upsertHealthSamples(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO health_samples (
      id, source, metric, date, recorded_at, recorded_at_ms,
      value, unit, sub_type, meta_json, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      value = excluded.value,
      unit = excluded.unit,
      sub_type = excluded.sub_type,
      meta_json = excluded.meta_json,
      ingested_at = excluded.ingested_at
  `);
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      stmt.run(
        r.id,
        r.source,
        r.metric,
        r.date,
        r.recorded_at,
        r.recorded_at_ms,
        r.value,
        r.unit,
        r.sub_type ?? null,
        r.meta_json ?? null,
        r.ingested_at ?? now,
      );
    }
    db.exec("COMMIT");
    return rows.length;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function upsertDailyHealthSummaries(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO daily_health_summaries (
      id, source, date, steps, distance_m, calories_kcal, active_stand_hours,
      resting_hr_bpm, avg_hr_bpm, min_hr_bpm, max_hr_bpm,
      avg_spo2_pct, avg_stress, avg_hrv_ms, meta_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      steps = COALESCE(excluded.steps, daily_health_summaries.steps),
      distance_m = COALESCE(excluded.distance_m, daily_health_summaries.distance_m),
      calories_kcal = COALESCE(excluded.calories_kcal, daily_health_summaries.calories_kcal),
      active_stand_hours = COALESCE(excluded.active_stand_hours, daily_health_summaries.active_stand_hours),
      resting_hr_bpm = COALESCE(excluded.resting_hr_bpm, daily_health_summaries.resting_hr_bpm),
      avg_hr_bpm = COALESCE(excluded.avg_hr_bpm, daily_health_summaries.avg_hr_bpm),
      min_hr_bpm = COALESCE(excluded.min_hr_bpm, daily_health_summaries.min_hr_bpm),
      max_hr_bpm = COALESCE(excluded.max_hr_bpm, daily_health_summaries.max_hr_bpm),
      avg_spo2_pct = COALESCE(excluded.avg_spo2_pct, daily_health_summaries.avg_spo2_pct),
      avg_stress = COALESCE(excluded.avg_stress, daily_health_summaries.avg_stress),
      avg_hrv_ms = COALESCE(excluded.avg_hrv_ms, daily_health_summaries.avg_hrv_ms),
      meta_json = COALESCE(excluded.meta_json, daily_health_summaries.meta_json),
      updated_at = excluded.updated_at
  `);
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      stmt.run(
        r.id,
        r.source,
        r.date,
        r.steps ?? null,
        r.distance_m ?? null,
        r.calories_kcal ?? null,
        r.active_stand_hours ?? null,
        r.resting_hr_bpm ?? null,
        r.avg_hr_bpm ?? null,
        r.min_hr_bpm ?? null,
        r.max_hr_bpm ?? null,
        r.avg_spo2_pct ?? null,
        r.avg_stress ?? null,
        r.avg_hrv_ms ?? null,
        r.meta_json ?? null,
        r.updated_at ?? now,
      );
    }
    db.exec("COMMIT");
    return rows.length;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function upsertWorkouts(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO workouts (
      id, source, date, sport_type, start_at, start_at_ms, end_at, end_at_ms,
      duration_seconds, calories_kcal, distance_m, avg_hr_bpm, max_hr_bpm,
      meta_json, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      sport_type = excluded.sport_type,
      end_at = excluded.end_at,
      end_at_ms = excluded.end_at_ms,
      duration_seconds = excluded.duration_seconds,
      calories_kcal = excluded.calories_kcal,
      distance_m = excluded.distance_m,
      avg_hr_bpm = excluded.avg_hr_bpm,
      max_hr_bpm = excluded.max_hr_bpm,
      meta_json = excluded.meta_json,
      ingested_at = excluded.ingested_at
  `);
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      stmt.run(
        r.id,
        r.source,
        r.date,
        r.sport_type,
        r.start_at,
        r.start_at_ms,
        r.end_at,
        r.end_at_ms,
        r.duration_seconds,
        r.calories_kcal ?? null,
        r.distance_m ?? null,
        r.avg_hr_bpm ?? null,
        r.max_hr_bpm ?? null,
        r.meta_json ?? null,
        r.ingested_at ?? now,
      );
    }
    db.exec("COMMIT");
    return rows.length;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function upsertDesktopSessions(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO desktop_sessions (
      id, source, date, app_id, window_title, state,
      start_at, start_at_ms, end_at, end_at_ms, duration_seconds, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      window_title = excluded.window_title,
      state = excluded.state,
      end_at = excluded.end_at,
      end_at_ms = excluded.end_at_ms,
      duration_seconds = excluded.duration_seconds,
      updated_at = excluded.updated_at
  `);
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      stmt.run(
        r.id,
        r.source ?? "desktop",
        r.date,
        r.app_id,
        r.window_title ?? null,
        r.state ?? "active",
        r.start_at,
        r.start_at_ms,
        r.end_at,
        r.end_at_ms,
        r.duration_seconds,
        r.updated_at ?? now,
      );
    }
    db.exec("COMMIT");
    return rows.length;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function upsertBrowserVisits(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO browser_visits (
      id, source, browser, profile, date, visited_at, visited_at_ms,
      domain, url, title, duration_seconds, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = COALESCE(excluded.title, browser_visits.title),
      duration_seconds = COALESCE(excluded.duration_seconds, browser_visits.duration_seconds),
      ingested_at = excluded.ingested_at
  `);
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      stmt.run(
        r.id,
        r.source ?? "browser",
        r.browser,
        r.profile,
        r.date,
        r.visited_at,
        r.visited_at_ms,
        r.domain,
        r.url,
        r.title ?? null,
        r.duration_seconds ?? null,
        r.ingested_at ?? now,
      );
    }
    db.exec("COMMIT");
    return rows.length;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

export function queryLifelogOverview(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      dbPath,
      exists: false,
      counts: {
        sleep_sessions: 0,
        health_samples: 0,
        daily_health_summaries: 0,
        workouts: 0,
        desktop_sessions: 0,
        browser_visits: 0,
      },
      dateRange: { earliest: null, latest: null },
      watermarks: {},
    };
  }
  return withLifelogDb(
    dbPath,
    (db) => {
      const countOf = (table) => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0);
      const counts = {
        sleep_sessions: countOf("sleep_sessions"),
        health_samples: countOf("health_samples"),
        daily_health_summaries: countOf("daily_health_summaries"),
        workouts: countOf("workouts"),
        desktop_sessions: countOf("desktop_sessions"),
        browser_visits: countOf("browser_visits"),
      };
      const rangeRow = db
        .prepare(`
          SELECT MIN(d) AS earliest, MAX(d) AS latest FROM (
            SELECT date AS d FROM sleep_sessions
            UNION ALL SELECT date AS d FROM health_samples
            UNION ALL SELECT date AS d FROM daily_health_summaries
            UNION ALL SELECT date AS d FROM workouts
            UNION ALL SELECT date AS d FROM desktop_sessions
            UNION ALL SELECT date AS d FROM browser_visits
          )
        `)
        .get();
      const metaRows = db
        .prepare("SELECT key, value, updated_at FROM lifelog_meta WHERE key LIKE 'watermark:%' ORDER BY key")
        .all();
      const watermarks = {};
      for (const row of metaRows) {
        watermarks[row.key] = { value: row.value, updatedAt: row.updated_at };
      }
      return {
        dbPath,
        exists: true,
        counts,
        dateRange: {
          earliest: rangeRow?.earliest ?? null,
          latest: rangeRow?.latest ?? null,
        },
        watermarks,
      };
    },
    { readOnly: true },
  );
}

function round1(n) {
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

export function queryLifelogDay(dbPath, { date = formatLocalDate(), topN = 10 } = {}) {
  if (!isValidDateString(date)) {
    throw new Error(`Invalid date "${date}": expected YYYY-MM-DD`);
  }
  const limit = Math.max(1, Math.min(50, Number(topN) || 10));
  const empty = {
    date,
    exists: Boolean(dbPath && fs.existsSync(dbPath)),
    sleep: { sessions: [], totalAsleepMinutes: 0, totalAwakeMinutes: 0, deepMinutes: 0, lightMinutes: 0, remMinutes: 0, napMinutes: 0, avgScore: null },
    health: {
      steps: null,
      distanceMeters: null,
      caloriesKcal: null,
      activeStandHours: null,
      restingHrBpm: null,
      avgHrBpm: null,
      minHrBpm: null,
      maxHrBpm: null,
      abnormalHrCount: 0,
      avgSpo2Pct: null,
      avgStress: null,
      avgHrvMs: null,
      bySource: [],
    },
    workouts: { count: 0, totalDurationSeconds: 0, totalCaloriesKcal: 0, items: [] },
    desktop: { totalActiveSeconds: 0, totalIdleSeconds: 0, totalLockedSeconds: 0, topApps: [] },
    browser: { totalVisits: 0, uniqueDomains: 0, topDomains: [] },
  };
  if (!dbPath || !fs.existsSync(dbPath)) {
    return empty;
  }

  return withLifelogDb(
    dbPath,
    (db) => {
      // 1. Sleep (deduplicate overlapping same-source multi-device records, e.g. band + phone coarse estimate)
      const rawSleepRows = db
        .prepare(
          "SELECT id, source, start_at, start_at_ms, end_at, end_at_ms, duration_minutes, asleep_minutes, awake_minutes, deep_minutes, light_minutes, rem_minutes, score, is_nap, stages_json FROM sleep_sessions WHERE date = ? ORDER BY start_at_ms ASC",
        )
        .all(date);
      const sleepRows = deduplicateOverlappingSleepSessions(rawSleepRows, { order: "asc" });
      let totalAsleep = 0;
      let totalAwake = 0;
      let deep = 0;
      let light = 0;
      let rem = 0;
      let nap = 0;
      const scores = [];
      for (const s of sleepRows) {
        totalAsleep += Number(s.asleep_minutes || 0);
        totalAwake += Number(s.awake_minutes || 0);
        deep += Number(s.deep_minutes || 0);
        light += Number(s.light_minutes || 0);
        rem += Number(s.rem_minutes || 0);
        if (s.is_nap) nap += Number(s.asleep_minutes || 0);
        if (Number.isFinite(s.score)) scores.push(Number(s.score));
      }
      const avgScore = scores.length > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;

      // 2. Daily health summaries + sample-level fallback/aggregation
      const dailyRows = db
        .prepare("SELECT * FROM daily_health_summaries WHERE date = ? ORDER BY source ASC")
        .all(date);
      const hrStats = db
        .prepare(
          "SELECT AVG(value) AS avg_hr, MIN(value) AS min_hr, MAX(value) AS max_hr FROM health_samples WHERE date = ? AND metric = 'heart_rate' AND (sub_type IS NULL OR sub_type != 'resting')",
        )
        .get(date);
      const restingHr = db
        .prepare(
          "SELECT AVG(value) AS v FROM health_samples WHERE date = ? AND (metric = 'resting_heart_rate' OR (metric = 'heart_rate' AND sub_type = 'resting'))",
        )
        .get(date);
      const abnormalHr = db
        .prepare("SELECT COUNT(*) AS c FROM health_samples WHERE date = ? AND metric = 'abnormal_heart_rate'")
        .get(date);
      const spo2Stats = db
        .prepare("SELECT AVG(value) AS v FROM health_samples WHERE date = ? AND metric = 'spo2'")
        .get(date);
      const stressStats = db
        .prepare("SELECT AVG(value) AS v FROM health_samples WHERE date = ? AND metric = 'stress'")
        .get(date);
      const hrvStats = db
        .prepare("SELECT AVG(value) AS v FROM health_samples WHERE date = ? AND metric = 'hrv'")
        .get(date);
      const stepsSampleSum = db
        .prepare("SELECT SUM(value) AS v FROM health_samples WHERE date = ? AND metric = 'steps'")
        .get(date);
      const calSampleSum = db
        .prepare("SELECT SUM(value) AS v FROM health_samples WHERE date = ? AND metric = 'calories'")
        .get(date);

      const pickMax = (vals) => {
        const nums = vals.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number);
        return nums.length > 0 ? Math.max(...nums) : null;
      };
      const pickAvg = (vals) => {
        const nums = vals.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number);
        return nums.length > 0 ? round1(nums.reduce((a, b) => a + b, 0) / nums.length) : null;
      };

      const steps = pickMax([
        ...dailyRows.map((r) => r.steps),
        stepsSampleSum?.v ?? null,
      ]);
      const distanceMeters = pickMax(dailyRows.map((r) => r.distance_m));
      const caloriesKcal = pickMax([
        ...dailyRows.map((r) => r.calories_kcal),
        calSampleSum?.v ?? null,
      ]);
      const activeStandHours = pickMax(dailyRows.map((r) => r.active_stand_hours));
      const restingHrBpm = pickAvg([...dailyRows.map((r) => r.resting_hr_bpm), restingHr?.v ?? null]);
      const avgHrBpm = hrStats?.avg_hr != null ? round1(hrStats.avg_hr) : pickAvg(dailyRows.map((r) => r.avg_hr_bpm));
      const minHrBpm = hrStats?.min_hr != null ? round1(hrStats.min_hr) : pickMax(dailyRows.map((r) => r.min_hr_bpm));
      const maxHrBpm = hrStats?.max_hr != null ? round1(hrStats.max_hr) : pickMax(dailyRows.map((r) => r.max_hr_bpm));
      const avgSpo2Pct = spo2Stats?.v != null ? round1(spo2Stats.v) : pickAvg(dailyRows.map((r) => r.avg_spo2_pct));
      const avgStress = stressStats?.v != null ? round1(stressStats.v) : pickAvg(dailyRows.map((r) => r.avg_stress));
      const avgHrvMs = hrvStats?.v != null ? round1(hrvStats.v) : pickAvg(dailyRows.map((r) => r.avg_hrv_ms));

      // 3. Workouts
      const workoutRows = db
        .prepare(
          "SELECT id, source, sport_type, start_at, end_at, duration_seconds, calories_kcal, distance_m, avg_hr_bpm, max_hr_bpm FROM workouts WHERE date = ? ORDER BY start_at_ms ASC",
        )
        .all(date);
      const totalWorkoutSeconds = workoutRows.reduce((s, w) => s + Number(w.duration_seconds || 0), 0);
      const totalWorkoutCalories = round1(workoutRows.reduce((s, w) => s + Number(w.calories_kcal || 0), 0)) ?? 0;

      // 4. Desktop sessions
      const desktopStateRows = db
        .prepare("SELECT state, SUM(duration_seconds) AS total_sec FROM desktop_sessions WHERE date = ? GROUP BY state")
        .all(date);
      let totalActiveSeconds = 0;
      let totalIdleSeconds = 0;
      let totalLockedSeconds = 0;
      for (const row of desktopStateRows) {
        if (row.state === "active") totalActiveSeconds = Number(row.total_sec || 0);
        else if (row.state === "idle") totalIdleSeconds = Number(row.total_sec || 0);
        else if (row.state === "locked") totalLockedSeconds = Number(row.total_sec || 0);
      }
      const topApps = db
        .prepare(`
          SELECT app_id, SUM(duration_seconds) AS duration_seconds, COUNT(*) AS sessions
          FROM desktop_sessions
          WHERE date = ? AND state = 'active'
          GROUP BY app_id
          ORDER BY duration_seconds DESC, app_id ASC
          LIMIT ?
        `)
        .all(date, limit)
        .map((r) => ({
          appId: r.app_id,
          durationSeconds: Number(r.duration_seconds || 0),
          sessions: Number(r.sessions || 0),
        }));

      // 5. Browser visits
      const browserTotals = db
        .prepare("SELECT COUNT(*) AS total, COUNT(DISTINCT domain) AS unique_domains FROM browser_visits WHERE date = ?")
        .get(date);
      const topDomains = db
        .prepare(`
          SELECT domain, COUNT(*) AS visits, MAX(title) AS sample_title
          FROM browser_visits
          WHERE date = ?
          GROUP BY domain
          ORDER BY visits DESC, domain ASC
          LIMIT ?
        `)
        .all(date, limit)
        .map((r) => ({
          domain: r.domain,
          visits: Number(r.visits || 0),
          sampleTitle: r.sample_title || null,
        }));

      return {
        date,
        exists: true,
        sleep: {
          sessions: sleepRows.map((s) => ({
            id: s.id,
            source: s.source,
            startAt: s.start_at,
            endAt: s.end_at,
            durationMinutes: s.duration_minutes,
            asleepMinutes: s.asleep_minutes,
            awakeMinutes: s.awake_minutes,
            deepMinutes: s.deep_minutes,
            lightMinutes: s.light_minutes,
            remMinutes: s.rem_minutes,
            score: s.score,
            isNap: Boolean(s.is_nap),
          })),
          totalAsleepMinutes: totalAsleep,
          totalAwakeMinutes: totalAwake,
          deepMinutes: deep,
          lightMinutes: light,
          remMinutes: rem,
          napMinutes: nap,
          avgScore,
        },
        health: {
          steps: steps !== null ? Math.round(steps) : null,
          distanceMeters: distanceMeters !== null ? round1(distanceMeters) : null,
          caloriesKcal: caloriesKcal !== null ? round1(caloriesKcal) : null,
          activeStandHours: activeStandHours !== null ? Math.round(activeStandHours) : null,
          restingHrBpm,
          avgHrBpm,
          minHrBpm,
          maxHrBpm,
          abnormalHrCount: Number(abnormalHr?.c || 0),
          avgSpo2Pct,
          avgStress,
          avgHrvMs,
          bySource: dailyRows.map((r) => ({
            source: r.source,
            steps: r.steps,
            caloriesKcal: r.calories_kcal,
            activeStandHours: r.active_stand_hours,
            restingHrBpm: r.resting_hr_bpm,
          })),
        },
        workouts: {
          count: workoutRows.length,
          totalDurationSeconds: totalWorkoutSeconds,
          totalCaloriesKcal: totalWorkoutCalories,
          items: workoutRows.map((w) => ({
            id: w.id,
            source: w.source,
            sportType: w.sport_type,
            startAt: w.start_at,
            endAt: w.end_at,
            durationSeconds: w.duration_seconds,
            caloriesKcal: w.calories_kcal,
            distanceMeters: w.distance_m,
            avgHrBpm: w.avg_hr_bpm,
            maxHrBpm: w.max_hr_bpm,
          })),
        },
        desktop: {
          totalActiveSeconds,
          totalIdleSeconds,
          totalLockedSeconds,
          topApps,
        },
        browser: {
          totalVisits: Number(browserTotals?.total || 0),
          uniqueDomains: Number(browserTotals?.unique_domains || 0),
          topDomains,
        },
      };
    },
    { readOnly: true },
  );
}

function normalizeEventBound(raw, { isEnd = false } = {}) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (isValidDateString(s)) {
    const range = parseDateToRangeMs(s);
    return isEnd ? range.endMs : range.startMs;
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp or date "${raw}"`);
  }
  return ms;
}

export function queryLifelogEvents(
  dbPath,
  { source = null, metric = null, from = null, to = null, limit = 100, offset = 0 } = {},
) {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const fromMs = normalizeEventBound(from, { isEnd: false });
  const toMs = normalizeEventBound(to, { isEnd: true });
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new Error("Invalid time range: 'from' must be <= 'to'");
  }
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { count: 0, events: [] };
  }

  const normalizedSource = source ? String(source).trim().toLowerCase() : null;
  const normalizedMetric = metric ? String(metric).trim().toLowerCase() : null;

  return withLifelogDb(
    dbPath,
    (db) => {
      const events = [];
      const addTimeClause = (col, clauses, params) => {
        if (fromMs !== null) {
          clauses.push(`${col} >= ?`);
          params.push(fromMs);
        }
        if (toMs !== null) {
          clauses.push(`${col} <= ?`);
          params.push(toMs);
        }
      };

      const fetchCap = safeLimit + safeOffset;

      const wantSleep = !normalizedSource || ["sleep", "xiaomi", "apple_health"].includes(normalizedSource);
      const wantHealth = !normalizedSource || ["health", "xiaomi", "apple_health"].includes(normalizedSource);
      const wantWorkouts = !normalizedSource || ["workouts", "workout", "xiaomi", "apple_health"].includes(normalizedSource);
      const wantDesktop = !normalizedSource || normalizedSource === "desktop";
      const wantBrowser = !normalizedSource || normalizedSource === "browser";
      const providerFilter =
        normalizedSource === "xiaomi" || normalizedSource === "apple_health" ? normalizedSource : null;

      if (wantSleep && !normalizedMetric) {
        const clauses = [];
        const params = [];
        if (providerFilter) {
          clauses.push("source = ?");
          params.push(providerFilter);
        }
        addTimeClause("start_at_ms", clauses, params);
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rawRows = db
          .prepare(`SELECT * FROM sleep_sessions ${where} ORDER BY start_at_ms DESC LIMIT ?`)
          .all(...params, fetchCap);
        const rows = deduplicateOverlappingSleepSessions(rawRows, { order: "desc" });
        for (const r of rows) {
          events.push({
            kind: "sleep",
            id: r.id,
            source: r.source,
            date: r.date,
            timestamp: r.start_at,
            timestampMs: r.start_at_ms,
            endAt: r.end_at,
            asleepMinutes: r.asleep_minutes,
            deepMinutes: r.deep_minutes,
            lightMinutes: r.light_minutes,
            remMinutes: r.rem_minutes,
            awakeMinutes: r.awake_minutes,
            score: r.score,
            isNap: Boolean(r.is_nap),
          });
        }
      }

      if (wantHealth) {
        const clauses = [];
        const params = [];
        if (providerFilter) {
          clauses.push("source = ?");
          params.push(providerFilter);
        }
        if (normalizedMetric) {
          clauses.push("metric = ?");
          params.push(normalizedMetric);
        }
        addTimeClause("recorded_at_ms", clauses, params);
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = db
          .prepare(`SELECT * FROM health_samples ${where} ORDER BY recorded_at_ms DESC LIMIT ?`)
          .all(...params, fetchCap);
        for (const r of rows) {
          events.push({
            kind: "health",
            id: r.id,
            source: r.source,
            metric: r.metric,
            date: r.date,
            timestamp: r.recorded_at,
            timestampMs: r.recorded_at_ms,
            value: r.value,
            unit: r.unit,
            subType: r.sub_type,
          });
        }
      }

      if (wantWorkouts && !normalizedMetric) {
        const clauses = [];
        const params = [];
        if (providerFilter) {
          clauses.push("source = ?");
          params.push(providerFilter);
        }
        addTimeClause("start_at_ms", clauses, params);
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = db
          .prepare(`SELECT * FROM workouts ${where} ORDER BY start_at_ms DESC LIMIT ?`)
          .all(...params, fetchCap);
        for (const r of rows) {
          events.push({
            kind: "workout",
            id: r.id,
            source: r.source,
            sportType: r.sport_type,
            date: r.date,
            timestamp: r.start_at,
            timestampMs: r.start_at_ms,
            endAt: r.end_at,
            durationSeconds: r.duration_seconds,
            caloriesKcal: r.calories_kcal,
            distanceMeters: r.distance_m,
            avgHrBpm: r.avg_hr_bpm,
          });
        }
      }

      if (wantDesktop && !normalizedMetric) {
        const clauses = [];
        const params = [];
        addTimeClause("start_at_ms", clauses, params);
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = db
          .prepare(`SELECT * FROM desktop_sessions ${where} ORDER BY start_at_ms DESC LIMIT ?`)
          .all(...params, fetchCap);
        for (const r of rows) {
          events.push({
            kind: "desktop",
            id: r.id,
            source: r.source,
            date: r.date,
            appId: r.app_id,
            windowTitle: r.window_title,
            state: r.state,
            timestamp: r.start_at,
            timestampMs: r.start_at_ms,
            endAt: r.end_at,
            durationSeconds: r.duration_seconds,
          });
        }
      }

      if (wantBrowser && !normalizedMetric) {
        const clauses = [];
        const params = [];
        addTimeClause("visited_at_ms", clauses, params);
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = db
          .prepare(`SELECT * FROM browser_visits ${where} ORDER BY visited_at_ms DESC LIMIT ?`)
          .all(...params, fetchCap);
        for (const r of rows) {
          events.push({
            kind: "browser",
            id: r.id,
            source: r.source,
            browser: r.browser,
            profile: r.profile,
            date: r.date,
            timestamp: r.visited_at,
            timestampMs: r.visited_at_ms,
            domain: r.domain,
            url: r.url,
            title: r.title,
          });
        }
      }

      events.sort((a, b) => Number(b.timestampMs || 0) - Number(a.timestampMs || 0));
      const paged = events.slice(safeOffset, safeOffset + safeLimit).map(({ timestampMs, ...rest }) => rest);
      return { count: paged.length, events: paged };
    },
    { readOnly: true },
  );
}

export async function runLifelogSqlAsync(dbPath, sql, params = [], opts = {}) {
  const maxSqlLength = opts.maxSqlLength ?? SQL_LIMITS.maxSqlLength;
  const maxParams = opts.maxParams ?? SQL_LIMITS.maxParams;
  const maxRows = opts.maxRows ?? SQL_LIMITS.maxRows;
  const maxBytes = opts.maxBytes ?? SQL_LIMITS.maxBytes;
  const timeoutMs = opts.timeoutMs ?? SQL_LIMITS.timeoutMs;
  const validated = validateReadonlySql(sql, params, { maxSqlLength, maxParams });
  const statement = validated.statement ?? validated.sql ?? sql;
  const validatedParams = validated.params ?? params;
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { rows: [], truncated: false, truncatedReason: null };
  }
  return await runSqlInWorker({
    dbPath,
    statement,
    params: validatedParams,
    maxRows,
    maxBytes,
    timeoutMs,
  });
}
