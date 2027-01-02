/**
 * Apple Health / Apple Watch lifelog collector:
 *   1) CLI offline import: export.xml, export.zip (zero-dependency ZIP extractor), or Health Auto Export JSON.
 *   2) Optional local/LAN HTTP ingest server (Bearer token auth from 0600 file, default 127.0.0.1, disabled by default).
 * Normalizes all records into the same health_samples / sleep_sessions / daily_health_summaries / workouts
 * tables used by Xiaomi, distinguished by source = 'apple_health'.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

import {
  formatLocalDate,
  upsertDailyHealthSummaries,
  upsertHealthSamples,
  upsertSleepSessions,
  upsertWorkouts,
  withLifelogDb,
} from "./store.mjs";

const MAX_INGEST_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

const APPLE_METRIC_MAP = Object.freeze({
  HKQuantityTypeIdentifierHeartRate: { metric: "heart_rate", unit: "bpm", subType: "passive" },
  HKQuantityTypeIdentifierRestingHeartRate: { metric: "resting_heart_rate", unit: "bpm", subType: "resting" },
  HKQuantityTypeIdentifierOxygenSaturation: { metric: "spo2", unit: "%", scalePercent: true },
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: { metric: "hrv", unit: "ms" },
  HKQuantityTypeIdentifierStepCount: { metric: "steps", unit: "steps" },
  HKQuantityTypeIdentifierActiveEnergyBurned: { metric: "calories", unit: "kcal" },
  HKQuantityTypeIdentifierDistanceWalkingRunning: { metric: "distance_m", unit: "m" },
  HKQuantityTypeIdentifierAppleStandTime: { metric: "active_stand", unit: "min" },
  HKCategoryTypeIdentifierHighHeartRateEvent: { metric: "abnormal_heart_rate", unit: "event", subType: "high" },
  HKCategoryTypeIdentifierLowHeartRateEvent: { metric: "abnormal_heart_rate", unit: "event", subType: "low" },
});

const SLEEP_VALUE_STAGE_MAP = Object.freeze({
  HKCategoryValueSleepAnalysisAsleepDeep: "deep",
  HKCategoryValueSleepAnalysisAsleepCore: "light",
  HKCategoryValueSleepAnalysisAsleepREM: "rem",
  HKCategoryValueSleepAnalysisAsleepUnspecified: "light",
  HKCategoryValueSleepAnalysisAsleep: "light",
  HKCategoryValueSleepAnalysisAwake: "awake",
});

function hashId(prefix, ...parts) {
  const digest = crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 20);
  return `${prefix}_${digest}`;
}

export function parseAppleDate(raw) {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim();
  // Apple Health XML format: "2026-12-31 23:15:00 +0800"
  const m = s.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+([+-]\d{2})(\d{2})$/);
  const isoCandidate = m ? `${m[1]}T${m[2]}${m[3]}:${m[4]}` : s;
  const ms = Date.parse(isoCandidate);
  return Number.isFinite(ms) ? ms : null;
}

function parseXmlAttributes(tagContent) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)="([^"]*)"/g;
  let match;
  while ((match = re.exec(tagContent)) !== null) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

function groupSleepSegments(segments) {
  if (!segments.length) return [];
  const sorted = [...segments].sort((a, b) => a.startMs - b.startMs);
  const clusters = [];
  const MAX_GAP_MS = 45 * 60 * 1000;

  for (const seg of sorted) {
    const prev = clusters[clusters.length - 1];
    if (!prev || seg.startMs - prev.endMs > MAX_GAP_MS) {
      clusters.push({
        startMs: seg.startMs,
        endMs: seg.endMs,
        segments: [seg],
      });
    } else {
      if (seg.endMs > prev.endMs) prev.endMs = seg.endMs;
      prev.segments.push(seg);
    }
  }

  return clusters.map((c) => {
    let deepSec = 0;
    let lightSec = 0;
    let remSec = 0;
    let awakeSec = 0;
    for (const s of c.segments) {
      const dur = Math.max(0, Math.round((s.endMs - s.startMs) / 1000));
      if (s.stage === "deep") deepSec += dur;
      else if (s.stage === "rem") remSec += dur;
      else if (s.stage === "awake") awakeSec += dur;
      else lightSec += dur;
    }
    const deepMin = Math.round(deepSec / 60);
    const lightMin = Math.round(lightSec / 60);
    const remMin = Math.round(remSec / 60);
    const awakeMin = Math.round(awakeSec / 60);
    const asleepMin = deepMin + lightMin + remMin;
    const durationMin = Math.max(asleepMin + awakeMin, Math.round((c.endMs - c.startMs) / 60000));
    const wakeDate = formatLocalDate(c.endMs);
    return {
      id: hashId("ah_sleep", String(c.startMs), String(c.endMs)),
      source: "apple_health",
      date: wakeDate,
      start_at: new Date(c.startMs).toISOString(),
      start_at_ms: c.startMs,
      end_at: new Date(c.endMs).toISOString(),
      end_at_ms: c.endMs,
      duration_minutes: durationMin,
      asleep_minutes: asleepMin,
      awake_minutes: awakeMin,
      deep_minutes: deepMin || null,
      light_minutes: lightMin || null,
      rem_minutes: remMin || null,
      score: null,
      is_nap: asleepMin < 180 ? 1 : 0,
      stages_json: JSON.stringify(
        c.segments.map((s) => ({
          stage: s.stage,
          startAt: new Date(s.startMs).toISOString(),
          endAt: new Date(s.endMs).toISOString(),
        })),
      ),
      raw_json: null,
    };
  });
}

function buildDailySummariesFromSamples(samples) {
  const byDate = new Map();
  const ensure = (date) => {
    let entry = byDate.get(date);
    if (!entry) {
      entry = { steps: 0, hasSteps: false, calories: 0, hasCal: false, distance: 0, hasDist: false, standMin: 0, hasStand: false };
      byDate.set(date, entry);
    }
    return entry;
  };
  for (const s of samples) {
    const e = ensure(s.date);
    if (s.metric === "steps") {
      e.steps += s.value;
      e.hasSteps = true;
    } else if (s.metric === "calories") {
      e.calories += s.value;
      e.hasCal = true;
    } else if (s.metric === "distance_m") {
      e.distance += s.value;
      e.hasDist = true;
    } else if (s.metric === "active_stand") {
      e.standMin += s.value;
      e.hasStand = true;
    }
  }
  const summaries = [];
  for (const [date, e] of byDate.entries()) {
    if (!e.hasSteps && !e.hasCal && !e.hasDist && !e.hasStand) continue;
    summaries.push({
      id: `daily_apple_health_${date}`,
      source: "apple_health",
      date,
      steps: e.hasSteps ? Math.round(e.steps) : null,
      distance_m: e.hasDist ? Math.round(e.distance * 10) / 10 : null,
      calories_kcal: e.hasCal ? Math.round(e.calories * 10) / 10 : null,
      active_stand_hours: e.hasStand ? Math.round(e.standMin / 60) : null,
    });
  }
  return summaries;
}

export function parseAppleHealthXml(xmlText) {
  const healthSamples = [];
  const sleepSegments = [];
  const workouts = [];

  const recordRe = /<Record\b([^>]+?)\/?>/g;
  let match;
  while ((match = recordRe.exec(xmlText)) !== null) {
    const attrs = parseXmlAttributes(match[1]);
    const type = attrs.type;
    if (!type) continue;

    if (type === "HKCategoryTypeIdentifierSleepAnalysis") {
      const stage = SLEEP_VALUE_STAGE_MAP[attrs.value];
      if (!stage) continue;
      const startMs = parseAppleDate(attrs.startDate);
      const endMs = parseAppleDate(attrs.endDate);
      if (!startMs || !endMs || endMs <= startMs) continue;
      sleepSegments.push({ startMs, endMs, stage });
      continue;
    }

    const mapping = APPLE_METRIC_MAP[type];
    if (!mapping) continue;
    const startMs = parseAppleDate(attrs.startDate);
    if (!startMs) continue;

    let value = attrs.value !== undefined ? Number(attrs.value) : 1;
    if (!Number.isFinite(value)) {
      if (mapping.metric === "abnormal_heart_rate") value = 1;
      else continue;
    }
    if (mapping.scalePercent && value > 0 && value <= 1) {
      value = Math.round(value * 1000) / 10;
    }
    if (type === "HKQuantityTypeIdentifierDistanceWalkingRunning" && String(attrs.unit || "").toLowerCase() === "km") {
      value *= 1000;
    }

    healthSamples.push({
      id: hashId("ah_hs", mapping.metric, String(startMs), String(value), attrs.sourceName || ""),
      source: "apple_health",
      metric: mapping.metric,
      date: formatLocalDate(startMs),
      recorded_at: new Date(startMs).toISOString(),
      recorded_at_ms: startMs,
      value,
      unit: mapping.unit,
      sub_type: mapping.subType ?? null,
      meta_json: attrs.sourceName ? JSON.stringify({ device: attrs.sourceName }) : null,
    });
  }

  const workoutRe = /<Workout\b([^>]+?)\/?>/g;
  while ((match = workoutRe.exec(xmlText)) !== null) {
    const attrs = parseXmlAttributes(match[1]);
    const startMs = parseAppleDate(attrs.startDate);
    const endMs = parseAppleDate(attrs.endDate);
    if (!startMs || !endMs || endMs <= startMs) continue;
    const rawType = String(attrs.workoutActivityType || "other").replace(/^HKWorkoutActivityType/, "");
    const sportType = rawType.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase() || "other";
    const durRaw = Number(attrs.duration);
    const durSec =
      Number.isFinite(durRaw) && durRaw > 0
        ? String(attrs.durationUnit || "min").toLowerCase() === "s"
          ? Math.round(durRaw)
          : Math.round(durRaw * 60)
        : Math.round((endMs - startMs) / 1000);
    const calories = attrs.totalEnergyBurned !== undefined ? Number(attrs.totalEnergyBurned) : null;
    let distanceM = attrs.totalDistance !== undefined ? Number(attrs.totalDistance) : null;
    if (distanceM !== null && Number.isFinite(distanceM) && String(attrs.totalDistanceUnit || "").toLowerCase() === "km") {
      distanceM *= 1000;
    }

    workouts.push({
      id: hashId("ah_wo", sportType, String(startMs), String(endMs)),
      source: "apple_health",
      date: formatLocalDate(startMs),
      sport_type: sportType,
      start_at: new Date(startMs).toISOString(),
      start_at_ms: startMs,
      end_at: new Date(endMs).toISOString(),
      end_at_ms: endMs,
      duration_seconds: durSec,
      calories_kcal: Number.isFinite(calories) ? calories : null,
      distance_m: Number.isFinite(distanceM) ? distanceM : null,
      avg_hr_bpm: null,
      max_hr_bpm: null,
      meta_json: attrs.sourceName ? JSON.stringify({ device: attrs.sourceName }) : null,
    });
  }

  return {
    sleepSessions: groupSleepSegments(sleepSegments),
    healthSamples,
    dailySummaries: buildDailySummariesFromSamples(healthSamples),
    workouts,
  };
}

const HAE_METRIC_ALIASES = Object.freeze({
  heart_rate: { metric: "heart_rate", unit: "bpm", subType: "passive" },
  resting_heart_rate: { metric: "resting_heart_rate", unit: "bpm", subType: "resting" },
  blood_oxygen_saturation: { metric: "spo2", unit: "%" },
  spo2: { metric: "spo2", unit: "%" },
  heart_rate_variability: { metric: "hrv", unit: "ms" },
  hrv: { metric: "hrv", unit: "ms" },
  step_count: { metric: "steps", unit: "steps" },
  steps: { metric: "steps", unit: "steps" },
  active_energy: { metric: "calories", unit: "kcal" },
  calories: { metric: "calories", unit: "kcal" },
  apple_stand_time: { metric: "active_stand", unit: "min" },
  walking_running_distance: { metric: "distance_m", unit: "m" },
});

export function parseAppleHealthJson(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Apple Health JSON payload must be an object");
  }
  const root = payload.data && typeof payload.data === "object" ? payload.data : payload;
  const healthSamples = [];
  const sleepSessions = [];
  const workouts = [];

  // 1. Health Auto Export format: { data: { metrics: [{ name, units, data: [...] }], workouts: [...] } }
  if (Array.isArray(root.metrics)) {
    for (const m of root.metrics) {
      if (!m || typeof m !== "object" || !Array.isArray(m.data)) continue;
      const name = String(m.name || "").trim().toLowerCase().replace(/\s+/g, "_");
      if (name === "sleep_analysis" || name === "sleep") {
        for (const item of m.data) {
          const startMs = parseAppleDate(item.sleepStart || item.startDate || item.date);
          const endMs = parseAppleDate(item.sleepEnd || item.endDate);
          if (!startMs || !endMs || endMs <= startMs) continue;
          const deep = Number(item.deep ?? 0) * (item.deep < 24 ? 60 : 1);
          const core = Number(item.core ?? item.light ?? 0) * ((item.core ?? item.light ?? 0) < 24 ? 60 : 1);
          const rem = Number(item.rem ?? 0) * (item.rem < 24 ? 60 : 1);
          const awake = Number(item.awake ?? 0) * (item.awake < 24 ? 60 : 1);
          const asleep = Math.round(deep + core + rem) || Math.round((endMs - startMs) / 60000);
          sleepSessions.push({
            id: hashId("ah_sleep", String(startMs), String(endMs)),
            source: "apple_health",
            date: formatLocalDate(endMs),
            start_at: new Date(startMs).toISOString(),
            start_at_ms: startMs,
            end_at: new Date(endMs).toISOString(),
            end_at_ms: endMs,
            duration_minutes: Math.max(asleep + Math.round(awake), Math.round((endMs - startMs) / 60000)),
            asleep_minutes: asleep,
            awake_minutes: Math.round(awake),
            deep_minutes: Math.round(deep) || null,
            light_minutes: Math.round(core) || null,
            rem_minutes: Math.round(rem) || null,
            score: null,
            is_nap: asleep < 180 ? 1 : 0,
            stages_json: null,
            raw_json: null,
          });
        }
        continue;
      }

      const mapped = HAE_METRIC_ALIASES[name];
      if (!mapped) continue;
      for (const pt of m.data) {
        const tsMs = parseAppleDate(pt.date || pt.timestamp || pt.startDate);
        if (!tsMs) continue;
        let val = Number(pt.qty ?? pt.Avg ?? pt.avg ?? pt.value);
        if (!Number.isFinite(val)) continue;
        if (mapped.metric === "spo2" && val > 0 && val <= 1) val = Math.round(val * 1000) / 10;
        if (mapped.metric === "distance_m" && String(m.units || "").toLowerCase() === "km") val *= 1000;
        healthSamples.push({
          id: hashId("ah_hs", mapped.metric, String(tsMs), String(val)),
          source: "apple_health",
          metric: mapped.metric,
          date: formatLocalDate(tsMs),
          recorded_at: new Date(tsMs).toISOString(),
          recorded_at_ms: tsMs,
          value: val,
          unit: mapped.unit,
          sub_type: mapped.subType ?? null,
          meta_json: null,
        });
      }
    }
  }

  // 2. Simple iOS Shortcut / flat JSON format: { sleep: [...], samples: [...], workouts: [...] }
  if (Array.isArray(root.sleep)) {
    for (const s of root.sleep) {
      const startMs = parseAppleDate(s.startAt || s.start_at || s.startDate);
      const endMs = parseAppleDate(s.endAt || s.end_at || s.endDate);
      if (!startMs || !endMs || endMs <= startMs) continue;
      const asleepMin = Number(s.asleepMinutes ?? s.asleep_minutes ?? Math.round((endMs - startMs) / 60000));
      sleepSessions.push({
        id: hashId("ah_sleep", String(startMs), String(endMs)),
        source: "apple_health",
        date: formatLocalDate(endMs),
        start_at: new Date(startMs).toISOString(),
        start_at_ms: startMs,
        end_at: new Date(endMs).toISOString(),
        end_at_ms: endMs,
        duration_minutes: Math.round((endMs - startMs) / 60000),
        asleep_minutes: Math.round(asleepMin),
        awake_minutes: Number(s.awakeMinutes ?? 0),
        deep_minutes: s.deepMinutes ?? null,
        light_minutes: s.lightMinutes ?? null,
        rem_minutes: s.remMinutes ?? null,
        score: s.score ?? null,
        is_nap: asleepMin < 180 ? 1 : 0,
        stages_json: null,
        raw_json: null,
      });
    }
  }

  if (Array.isArray(root.samples)) {
    for (const item of root.samples) {
      const mapped = HAE_METRIC_ALIASES[String(item.metric || "").toLowerCase()];
      const metric = mapped?.metric || String(item.metric || "").toLowerCase();
      if (!metric) continue;
      const tsMs = parseAppleDate(item.recordedAt || item.timestamp || item.date);
      const val = Number(item.value);
      if (!tsMs || !Number.isFinite(val)) continue;
      healthSamples.push({
        id: hashId("ah_hs", metric, String(tsMs), String(val)),
        source: "apple_health",
        metric,
        date: formatLocalDate(tsMs),
        recorded_at: new Date(tsMs).toISOString(),
        recorded_at_ms: tsMs,
        value: val,
        unit: item.unit || mapped?.unit || "",
        sub_type: item.subType || mapped?.subType || null,
        meta_json: null,
      });
    }
  }

  if (Array.isArray(root.workouts)) {
    for (const w of root.workouts) {
      const startMs = parseAppleDate(w.start || w.startDate || w.startAt);
      const endMs = parseAppleDate(w.end || w.endDate || w.endAt);
      if (!startMs || !endMs || endMs <= startMs) continue;
      const sportType = String(w.name || w.sportType || w.type || "other")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "_");
      const durSec = Number.isFinite(Number(w.duration))
        ? Math.round(Number(w.duration))
        : Math.round((endMs - startMs) / 1000);
      const calories = Number(w.activeEnergyBurned?.qty ?? w.caloriesKcal ?? w.calories);
      let distance = Number(w.distance?.qty ?? w.distanceMeters ?? w.distance);
      if (Number.isFinite(distance) && String(w.distance?.units || "").toLowerCase() === "km") {
        distance *= 1000;
      }
      workouts.push({
        id: hashId("ah_wo", sportType, String(startMs), String(endMs)),
        source: "apple_health",
        date: formatLocalDate(startMs),
        sport_type: sportType,
        start_at: new Date(startMs).toISOString(),
        start_at_ms: startMs,
        end_at: new Date(endMs).toISOString(),
        end_at_ms: endMs,
        duration_seconds: durSec,
        calories_kcal: Number.isFinite(calories) ? calories : null,
        distance_m: Number.isFinite(distance) ? distance : null,
        avg_hr_bpm: Number.isFinite(Number(w.avgHeartRate)) ? Number(w.avgHeartRate) : null,
        max_hr_bpm: Number.isFinite(Number(w.maxHeartRate)) ? Number(w.maxHeartRate) : null,
        meta_json: null,
      });
    }
  }

  return {
    sleepSessions,
    healthSamples,
    dailySummaries: buildDailySummariesFromSamples(healthSamples),
    workouts,
  };
}

/**
 * Zero-dependency ZIP entry extractor for Apple Health export.zip (reads central directory).
 */
export function extractFileFromZipBuffer(zipBuf, matchFn) {
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory not found");
  }
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  while (pos + 46 <= cdEnd && pos + 46 <= zipBuf.length) {
    if (zipBuf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = zipBuf.readUInt16LE(pos + 10);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);
    const entryName = zipBuf.toString("utf8", pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (!matchFn(entryName)) continue;

    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for ${entryName}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressed = zipBuf.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) return { name: entryName, data: compressed };
    if (method === 8) return { name: entryName, data: zlib.inflateRawSync(compressed) };
    throw new Error(`Unsupported ZIP compression method ${method} for ${entryName}`);
  }
  return null;
}

export function ingestAppleHealthParsed(dbPath, parsed) {
  return withLifelogDb(dbPath, (db) => {
    const sleepInserted = upsertSleepSessions(db, parsed.sleepSessions);
    const samplesInserted = upsertHealthSamples(db, parsed.healthSamples);
    const summariesInserted = upsertDailyHealthSummaries(db, parsed.dailySummaries);
    const workoutsInserted = upsertWorkouts(db, parsed.workouts);
    return {
      source: "apple_health",
      sleepSessions: sleepInserted,
      healthSamples: samplesInserted,
      dailySummaries: summariesInserted,
      workouts: workoutsInserted,
    };
  });
}

export function importAppleHealthFile(cfg, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Apple Health export file not found: ${filePath}`);
  }
  const ext = path.extname(filePath).toLowerCase();
  let parsed;
  if (ext === ".json") {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    parsed = parseAppleHealthJson(raw);
  } else if (ext === ".zip") {
    const zipBuf = fs.readFileSync(filePath);
    const entry = extractFileFromZipBuffer(zipBuf, (name) => /(^|\/)export\.xml$/i.test(name));
    if (!entry) {
      throw new Error("export.xml not found inside ZIP archive");
    }
    parsed = parseAppleHealthXml(entry.data.toString("utf8"));
  } else if (ext === ".xml") {
    parsed = parseAppleHealthXml(fs.readFileSync(filePath, "utf8"));
  } else {
    throw new Error(`Unsupported Apple Health file extension "${ext}" (expected .xml, .zip, or .json)`);
  }
  return {
    file: filePath,
    ...ingestAppleHealthParsed(cfg.lifelogDbPath, parsed),
  };
}

function timingSafeTokenEquals(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function readIngestBearerToken(tokenFile) {
  if (!tokenFile || !fs.existsSync(tokenFile)) {
    throw new Error(
      `Apple Health ingest tokenFile is missing (${tokenFile || "unset"}). Create a chmod 600 token file and set lifelog.appleHealth.ingest.tokenFile.`,
    );
  }
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  if (!token) {
    throw new Error(`Apple Health ingest tokenFile is empty: ${tokenFile}`);
  }
  return token;
}

export function createAppleHealthIngestServer(cfg, { tokenOverride = null } = {}) {
  const ingestCfg = cfg?.lifelog?.appleHealth?.ingest || {};
  const expectedToken = tokenOverride ?? readIngestBearerToken(ingestCfg.tokenFile);

  const server = http.createServer((req, res) => {
    const sendJson = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(`${JSON.stringify(body)}\n`);
    };

    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      sendJson(200, { ok: true, service: "agent-memory-lifelog-apple-health" });
      return;
    }

    if (req.method !== "POST" || (urlPath !== "/ingest" && urlPath !== "/")) {
      sendJson(405, { error: "Method or path not allowed (use POST /ingest)" });
      return;
    }

    const authHeader = String(req.headers.authorization || "");
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !timingSafeTokenEquals(bearerMatch[1].trim(), expectedToken)) {
      sendJson(401, { error: "Unauthorized: valid Bearer token required" });
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_INGEST_BODY_BYTES) {
        aborted = true;
        sendJson(413, { error: "Payload too large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (aborted) return;
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const parsed = parseAppleHealthJson(payload);
        const result = ingestAppleHealthParsed(cfg.lifelogDbPath, parsed);
        sendJson(200, { ok: true, ...result });
      } catch (err) {
        sendJson(400, { error: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  return server;
}
