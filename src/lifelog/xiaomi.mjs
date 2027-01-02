/**
 * Xiaomi Mi Fitness (CN / global) cloud client, QR login, and incremental lifelog sync.
 * 100% independent zero-dependency Node.js 24 ESM implementation using node:crypto + fetch.
 *
 * Credentials are stored strictly outside <dataDir> (default ~/.config/agent-memory/lifelog-xiaomi-auth.json)
 * with chmod 0600 so they never enter lifelog.sqlite or backup repositories.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { atomicWriteText, safeChmodSync } from "../utils.mjs";
import { renderQrTerminal } from "./qr.mjs";
import {
  deduplicateOverlappingSleepSessions,
  formatLocalDate,
  getMeta,
  pruneOverlappingSleepSessions,
  setMeta,
  upsertDailyHealthSummaries,
  upsertHealthSamples,
  upsertSleepSessions,
  upsertWorkouts,
  withLifelogDb,
} from "./store.mjs";

const LOGIN_PREFIX = "&&&START&&&";
const LOGIN_QR_ENDPOINT = "https://account.xiaomi.com/longPolling/loginUrl";
const SERVICE_LOGIN_ENDPOINT = "https://account.xiaomi.com/pass/serviceLogin?_json=true&sid=miothealth";
const XIAOMI_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const KNOWN_REGIONS = new Set(["cn", "ru", "de", "i2", "sg", "us"]);
const SLEEP_STAGE_MAP = Object.freeze({ 2: "deep", 3: "light", 4: "rem", 5: "awake" });

export function rc4Drop1024(keyBuf, payloadBuf) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  let j = 0;
  const keyLen = keyBuf.length;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + keyBuf[i % keyLen]) & 255;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  let i = 0;
  j = 0;
  for (let k = 0; k < 1024; k += 1) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = Buffer.allocUnsafe(payloadBuf.length);
  for (let idx = 0; idx < payloadBuf.length; idx += 1) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const si = s[i];
    const sj = s[j];
    s[i] = sj;
    s[j] = si;
    out[idx] = payloadBuf[idx] ^ s[(si + sj) & 255];
  }
  return out;
}

export function generateNonce(nowMs = Date.now()) {
  const buf = Buffer.allocUnsafe(12);
  crypto.randomBytes(8).copy(buf, 0);
  buf.writeUInt32BE(Math.floor(nowMs / 60_000) >>> 0, 8);
  return buf;
}

export function deriveSignedNonce(ssecurityBuf, nonceBuf) {
  return crypto.createHash("sha256").update(Buffer.concat([ssecurityBuf, nonceBuf])).digest();
}

export function signXiaomiRequest(method, apiPath, formFields, signedNonceBuf) {
  let base = `${method}&${apiPath}&data=${formFields.data}`;
  if (formFields.rc4_hash__ !== undefined) {
    base += `&rc4_hash__=${formFields.rc4_hash__}`;
  }
  base += `&${signedNonceBuf.toString("base64")}`;
  return crypto.createHash("sha1").update(base, "utf8").digest("base64");
}

export function stripXiaomiJsonPrefix(rawText) {
  const text = String(rawText || "");
  const clean = text.startsWith(LOGIN_PREFIX) ? text.slice(LOGIN_PREFIX.length) : text;
  return JSON.parse(clean);
}

export function getXiaomiBaseUrl(region = "cn") {
  const r = String(region || "cn").trim().toLowerCase();
  if (!r || r === "cn") return "https://hlth.io.mi.com";
  if (!KNOWN_REGIONS.has(r)) {
    throw new Error(`Unsupported Xiaomi region "${region}" (expected one of: ${[...KNOWN_REGIONS].join(", ")})`);
  }
  return `https://${r}.hlth.io.mi.com`;
}

export function readXiaomiCredentials(credPath) {
  if (!credPath || !fs.existsSync(credPath)) return null;
  const raw = JSON.parse(fs.readFileSync(credPath, "utf8"));
  if (!raw || typeof raw !== "object" || !raw.userId || !raw.passToken) return null;
  return {
    userId: String(raw.userId),
    passToken: String(raw.passToken),
    region: String(raw.region || "cn").toLowerCase(),
    updatedAt: raw.updatedAt || null,
  };
}

export function writeXiaomiCredentials(credPath, { userId, passToken, region = "cn" }) {
  const dir = path.dirname(credPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmodSync(dir, 0o700);
  const payload = JSON.stringify(
    {
      userId: String(userId),
      passToken: String(passToken),
      region: String(region || "cn").toLowerCase(),
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  );
  atomicWriteText(credPath, `${payload}\n`, 0o600);
  safeChmodSync(credPath, 0o600);
}

function renderTerminalQr(url) {
  if (!url) return null;
  try {
    const useAnsi = !process.env.NO_COLOR;
    return renderQrTerminal(url, { ecLevel: "L", quietZone: 2, ansi: useAnsi });
  } catch {
    return null;
  }
}

export async function xiaomiQrLogin(
  cfg,
  {
    region = cfg?.lifelog?.xiaomi?.region || "cn",
    timeoutSeconds = 180,
    fetchImpl = fetch,
    onTicket = null,
  } = {},
) {
  const credPath = cfg?.lifelog?.xiaomi?.credentialsFile;
  if (!credPath) {
    throw new Error("lifelog.xiaomi.credentialsFile is not configured");
  }
  const deviceId = `wb_${crypto.randomUUID()}`;
  const query = new URLSearchParams({
    _qrsize: "480",
    qs: "%3Fsid%3Dxiaomiio%26_json%3Dtrue",
    callback: "https://sts.api.io.mi.com/sts",
    _hasLogo: "false",
    sid: "xiaomiio",
    serviceParam: "",
    _locale: "zh_CN",
    _dc: String(Date.now()),
  });

  const ticketResp = await fetchImpl(`${LOGIN_QR_ENDPOINT}?${query.toString()}`, {
    method: "GET",
    headers: {
      "User-Agent": XIAOMI_UA,
      Cookie: `deviceId=${deviceId}`,
    },
  });
  if (!ticketResp.ok) {
    throw new Error(`Xiaomi QR ticket request failed (HTTP ${ticketResp.status})`);
  }
  const ticket = stripXiaomiJsonPrefix(await ticketResp.text());
  if (!ticket?.qr || !ticket?.lp) {
    throw new Error("Xiaomi login service did not return QR ticket (qr/lp missing)");
  }

  let qrImagePath = null;
  try {
    const qrImgResp = await fetchImpl(ticket.qr, { headers: { "User-Agent": XIAOMI_UA } });
    if (qrImgResp.ok) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-mi-qr-"));
      safeChmodSync(tmpDir, 0o700);
      qrImagePath = path.join(tmpDir, "xiaomi-login-qr.png");
      fs.writeFileSync(qrImagePath, Buffer.from(await qrImgResp.arrayBuffer()), { mode: 0o600 });
    }
  } catch {
    // Non-fatal; loginUrl is still usable
  }

  const terminalQr = renderTerminalQr(ticket.loginUrl || ticket.qr);
  if (typeof onTicket === "function") {
    onTicket({
      loginUrl: ticket.loginUrl || ticket.qr,
      qrUrl: ticket.qr,
      qrImagePath,
      terminalQr,
      timeoutSeconds,
    });
  }

  const deadline = Date.now() + Math.max(15, Number(timeoutSeconds) || 180) * 1000;
  try {
    while (Date.now() < deadline) {
      const remainingMs = Math.max(1000, Math.min(25_000, deadline - Date.now()));
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), remainingMs);
      let pollResp;
      try {
        pollResp = await fetchImpl(ticket.lp, {
          method: "GET",
          headers: {
            "User-Agent": XIAOMI_UA,
            Cookie: `deviceId=${deviceId}`,
          },
          signal: ctrl.signal,
        });
      } catch (err) {
        if (err?.name === "AbortError") continue;
        throw err;
      } finally {
        clearTimeout(timer);
      }

      if (pollResp.status === 204 || pollResp.status === 408) continue;
      if (!pollResp.ok) {
        throw new Error(`Xiaomi QR poll failed (HTTP ${pollResp.status})`);
      }
      const body = stripXiaomiJsonPrefix(await pollResp.text());
      if (body?.code === 0 && body?.userId && body?.passToken) {
        writeXiaomiCredentials(credPath, {
          userId: String(body.userId),
          passToken: String(body.passToken).trim(),
          region,
        });
        return {
          ok: true,
          userId: String(body.userId),
          region,
          credentialsFile: credPath,
        };
      }
    }
    throw new Error("Xiaomi QR login timed out before confirmation. Please retry `agent-memory lifelog xiaomi-login`.");
  } finally {
    if (qrImagePath) {
      try { fs.rmSync(path.dirname(qrImagePath), { recursive: true, force: true }); } catch {}
    }
  }
}

function extractSetCookies(headers) {
  if (typeof headers?.getSetCookie === "function") {
    return headers.getSetCookie().map((c) => c.split(";", 1)[0].trim()).filter(Boolean);
  }
  const single = headers?.get?.("set-cookie");
  if (!single) return [];
  return single.split(/,(?=\s*[A-Za-z0-9_-]+=)/).map((c) => c.split(";", 1)[0].trim()).filter(Boolean);
}

async function authenticateXiaomiSession(creds, { credPath, fetchImpl = fetch } = {}) {
  const loginResp = await fetchImpl(SERVICE_LOGIN_ENDPOINT, {
    method: "GET",
    redirect: "manual",
    headers: {
      "User-Agent": XIAOMI_UA,
      Cookie: `userId=${creds.userId}; passToken=${creds.passToken}`,
    },
  });
  if (!loginResp.ok) {
    throw new Error(
      `Xiaomi session authentication failed (HTTP ${loginResp.status}). Credentials may have expired; re-run 'agent-memory lifelog xiaomi-login'.`,
    );
  }
  const payload = stripXiaomiJsonPrefix(await loginResp.text());
  if (!payload?.ssecurity || !payload?.location || !payload?.passToken) {
    throw new Error(
      "Xiaomi session token expired or invalid (missing ssecurity/location). Re-run 'agent-memory lifelog xiaomi-login'.",
    );
  }
  const newPassToken = String(payload.passToken).trim();
  if (credPath && newPassToken && newPassToken !== creds.passToken) {
    writeXiaomiCredentials(credPath, {
      userId: creds.userId,
      passToken: newPassToken,
      region: creds.region,
    });
  }
  const redirectResp = await fetchImpl(payload.location, {
    method: "GET",
    redirect: "manual",
    headers: { "User-Agent": XIAOMI_UA },
  });
  if (redirectResp.status >= 400) {
    throw new Error(
      `Xiaomi STS cookie exchange failed (HTTP ${redirectResp.status}). Re-run 'agent-memory lifelog xiaomi-login'.`,
    );
  }
  const cookieParts = extractSetCookies(redirectResp.headers);
  if (cookieParts.length === 0) {
    throw new Error("Xiaomi STS login returned no session cookies. Re-run 'agent-memory lifelog xiaomi-login'.");
  }
  return {
    userId: creds.userId,
    region: creds.region,
    ssecurity: Buffer.from(String(payload.ssecurity), "base64"),
    cookies: cookieParts.join("; "),
  };
}

async function callXiaomiCloudApi(session, apiPath, payload, { fetchImpl = fetch } = {}) {
  const baseUrl = getXiaomiBaseUrl(session.region);
  const nonce = generateNonce();
  const signedNonce = deriveSignedNonce(session.ssecurity, nonce);
  const plainForm = { data: JSON.stringify(payload) };
  plainForm.rc4_hash__ = signXiaomiRequest("POST", apiPath, plainForm, signedNonce);

  const encForm = {};
  for (const [k, v] of Object.entries(plainForm)) {
    encForm[k] = rc4Drop1024(signedNonce, Buffer.from(v, "utf8")).toString("base64");
  }
  encForm.signature = signXiaomiRequest("POST", apiPath, encForm, signedNonce);
  encForm._nonce = nonce.toString("base64");

  const body = new URLSearchParams(encForm).toString();
  const resp = await fetchImpl(`${baseUrl}${apiPath}`, {
    method: "POST",
    headers: {
      "User-Agent": XIAOMI_UA,
      Cookie: session.cookies,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  if (resp.status === 401 || resp.status === 403) {
    throw new Error("Xiaomi cloud session expired (HTTP 401/403). Re-run 'agent-memory lifelog xiaomi-login'.");
  }
  if (!resp.ok) {
    throw new Error(`Xiaomi cloud API ${apiPath} failed (HTTP ${resp.status})`);
  }
  const encText = (await resp.text()).trim();
  const decrypted = rc4Drop1024(signedNonce, Buffer.from(encText, "base64")).toString("utf8");
  const parsed = JSON.parse(decrypted);
  if (!parsed || typeof parsed !== "object" || parsed.code !== 0) {
    const msg = parsed?.message || `code=${parsed?.code}`;
    throw new Error(`Xiaomi cloud API ${apiPath} rejected request: ${msg}`);
  }
  return parsed.result || {};
}

async function fetchXiaomiPaged(session, apiPath, payload, arrayField, { fetchImpl = fetch, maxPages = 100 } = {}) {
  const all = [];
  let cursor = null;
  const seen = new Set();
  for (let page = 0; page < maxPages; page += 1) {
    const req = cursor ? { ...payload, next_key: cursor } : payload;
    const result = await callXiaomiCloudApi(session, apiPath, req, { fetchImpl });
    const batch = Array.isArray(result[arrayField]) ? result[arrayField] : [];
    all.push(...batch);
    if (!result.has_more) break;
    const next = result.next_key;
    if (!next || seen.has(String(next))) break;
    cursor = String(next);
    seen.add(cursor);
  }
  return all;
}

function parseItemValue(item) {
  if (!item || typeof item !== "object") return null;
  if (typeof item.value === "string") {
    try {
      return JSON.parse(item.value);
    } catch {
      return null;
    }
  }
  return item.value && typeof item.value === "object" ? item.value : null;
}

function toSecInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

export function parseXiaomiSleepRecords(records) {
  const out = [];
  for (const item of records || []) {
    const v = parseItemValue(item);
    if (!v) continue;
    const startSec = toSecInt(v.bedtime ?? v.device_bedtime ?? v.bed_timestamp);
    const endSec = toSecInt(v.wake_up_time ?? v.device_wake_up_time ?? v.out_bed_timestamp ?? item.time);
    if (!startSec || !endSec || endSec <= startSec) continue;

    const startMs = startSec * 1000;
    const endMs = endSec * 1000;
    const spanMin = Math.max(0, Math.floor((endSec - startSec) / 60));
    const deepMin = Number.isFinite(Number(v.sleep_deep_duration)) ? Number(v.sleep_deep_duration) : null;
    const lightMin = Number.isFinite(Number(v.sleep_light_duration)) ? Number(v.sleep_light_duration) : null;
    const remMin = Number.isFinite(Number(v.sleep_rem_duration)) ? Number(v.sleep_rem_duration) : null;
    const awakeMin = Number.isFinite(Number(v.awake_duration ?? v.sleep_awake_duration))
      ? Number(v.awake_duration ?? v.sleep_awake_duration)
      : 0;
    const asleepMin = Number.isFinite(Number(v.duration))
      ? Number(v.duration)
      : Math.max(0, spanMin - awakeMin);

    const stages = [];
    if (Array.isArray(v.items)) {
      for (const seg of v.items) {
        const s0 = toSecInt(seg?.start_time);
        const s1 = toSecInt(seg?.end_time);
        const name = SLEEP_STAGE_MAP[Number(seg?.state)];
        if (s0 && s1 && s1 > s0 && name) {
          stages.push({
            stage: name,
            startAt: new Date(s0 * 1000).toISOString(),
            endAt: new Date(s1 * 1000).toISOString(),
          });
        }
      }
    }

    const rawScore = Number(v.score ?? v.sleep_score);
    const score = Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 100 ? Math.round(rawScore) : null;
    const isNap = v.is_nap !== undefined ? Boolean(v.is_nap) : asleepMin < 180;

    out.push({
      id: `mi_sleep_${startSec}_${endSec}`,
      source: "xiaomi",
      date: formatLocalDate(endMs),
      start_at: new Date(startMs).toISOString(),
      start_at_ms: startMs,
      end_at: new Date(endMs).toISOString(),
      end_at_ms: endMs,
      duration_minutes: Math.max(spanMin, asleepMin + awakeMin),
      asleep_minutes: Math.round(asleepMin),
      awake_minutes: Math.round(awakeMin),
      deep_minutes: deepMin !== null ? Math.round(deepMin) : null,
      light_minutes: lightMin !== null ? Math.round(lightMin) : null,
      rem_minutes: remMin !== null ? Math.round(remMin) : null,
      score,
      is_nap: isNap ? 1 : 0,
      stages_json: stages.length > 0 ? JSON.stringify(stages) : null,
      raw_json: null,
    });
  }
  return deduplicateOverlappingSleepSessions(out, { order: "asc" });
}

export function parseXiaomiHeartRateRecords(records, { resting = false, abnormal = false } = {}) {
  const out = [];
  for (const item of records || []) {
    const v = parseItemValue(item);
    if (!v) continue;
    const bpm = Number(v.bpm ?? v.heart_rate ?? v.value);
    if (!Number.isFinite(bpm) || bpm <= 0 || bpm > 260) continue;
    const sec = toSecInt(v.date_time ?? v.time ?? item.time);
    if (!sec) continue;
    const ms = sec * 1000;
    const metric = abnormal ? "abnormal_heart_rate" : resting ? "resting_heart_rate" : "heart_rate";
    const subType = abnormal
      ? String(v.type ?? v.level ?? "abnormal")
      : resting
        ? "resting"
        : Number(v.type)
          ? "active"
          : "passive";
    out.push({
      id: `mi_${metric}_${sec}`,
      source: "xiaomi",
      metric,
      date: formatLocalDate(ms),
      recorded_at: new Date(ms).toISOString(),
      recorded_at_ms: ms,
      value: bpm,
      unit: "bpm",
      sub_type: subType,
      meta_json: null,
    });
  }
  return out;
}

export function parseXiaomiScalarRecords(records, { metric, valueKeys, unit, min = 0, max = Infinity }) {
  const out = [];
  for (const item of records || []) {
    const v = parseItemValue(item);
    if (!v) continue;
    let val = null;
    for (const k of valueKeys) {
      if (v[k] !== undefined && v[k] !== null) {
        const n = Number(v[k]);
        if (Number.isFinite(n)) {
          val = n;
          break;
        }
      }
    }
    if (val === null || val < min || val > max) continue;
    const sec = toSecInt(v.time ?? item.time);
    if (!sec) continue;
    const ms = sec * 1000;
    out.push({
      id: `mi_${metric}_${sec}`,
      source: "xiaomi",
      metric,
      date: formatLocalDate(ms),
      recorded_at: new Date(ms).toISOString(),
      recorded_at_ms: ms,
      value: val,
      unit,
      sub_type: null,
      meta_json: null,
    });
  }
  return out;
}

export function parseXiaomiActivityRecords({ steps = [], calories = [], stand = [] } = {}) {
  const byDate = new Map();
  const ensure = (date) => {
    let e = byDate.get(date);
    if (!e) {
      e = { steps: null, distance_m: null, calories_kcal: null, active_stand_hours: null };
      byDate.set(date, e);
    }
    return e;
  };

  for (const item of steps) {
    const v = parseItemValue(item);
    const sec = toSecInt(v?.time ?? item?.time);
    if (!v || !sec) continue;
    const e = ensure(formatLocalDate(sec * 1000));
    const st = Number(v.steps ?? v.step);
    if (Number.isFinite(st) && st >= 0) e.steps = Math.max(e.steps ?? 0, Math.round(st));
    const dist = Number(v.distance);
    if (Number.isFinite(dist) && dist >= 0) e.distance_m = Math.max(e.distance_m ?? 0, dist);
    const cal = Number(v.calories);
    if (Number.isFinite(cal) && cal >= 0) e.calories_kcal = Math.max(e.calories_kcal ?? 0, cal);
  }

  for (const item of calories) {
    const v = parseItemValue(item);
    const sec = toSecInt(v?.time ?? item?.time);
    if (!v || !sec) continue;
    const e = ensure(formatLocalDate(sec * 1000));
    const cal = Number(v.calories ?? v.calorie ?? v.value);
    if (Number.isFinite(cal) && cal >= 0) e.calories_kcal = Math.max(e.calories_kcal ?? 0, cal);
  }

  for (const item of stand) {
    const v = parseItemValue(item);
    const sec = toSecInt(v?.time ?? item?.time);
    if (!v || !sec) continue;
    const e = ensure(formatLocalDate(sec * 1000));
    const hrs = Number(v.valid_stand ?? v.stand_hours ?? v.count ?? v.value);
    if (Number.isFinite(hrs) && hrs >= 0) e.active_stand_hours = Math.max(e.active_stand_hours ?? 0, Math.round(hrs));
  }

  return [...byDate.entries()].map(([date, e]) => ({
    id: `daily_xiaomi_${date}`,
    source: "xiaomi",
    date,
    ...e,
  }));
}

export function parseXiaomiWorkouts(records) {
  const out = [];
  for (const item of records || []) {
    const v = parseItemValue(item) || item;
    if (!v || typeof v !== "object") continue;
    const startSec = toSecInt(v.start_time ?? item.time);
    const endSec = toSecInt(v.end_time) ?? (startSec && Number(v.duration) > 0 ? startSec + Math.trunc(Number(v.duration)) : null);
    if (!startSec || !endSec || endSec <= startSec) continue;
    const startMs = startSec * 1000;
    const endMs = endSec * 1000;
    const sportType = String(v.category ?? v.sport_type ?? v.type ?? "workout").toLowerCase();
    const durationSec = Number.isFinite(Number(v.duration)) && Number(v.duration) > 0
      ? Math.round(Number(v.duration))
      : endSec - startSec;
    out.push({
      id: `mi_wo_${startSec}_${endSec}`,
      source: "xiaomi",
      date: formatLocalDate(startMs),
      sport_type: sportType,
      start_at: new Date(startMs).toISOString(),
      start_at_ms: startMs,
      end_at: new Date(endMs).toISOString(),
      end_at_ms: endMs,
      duration_seconds: durationSec,
      calories_kcal: Number.isFinite(Number(v.calories)) ? Number(v.calories) : null,
      distance_m: Number.isFinite(Number(v.distance)) ? Number(v.distance) : null,
      avg_hr_bpm: Number.isFinite(Number(v.avg_hrm ?? v.avg_hr)) ? Number(v.avg_hrm ?? v.avg_hr) : null,
      max_hr_bpm: Number.isFinite(Number(v.max_hrm ?? v.max_hr)) ? Number(v.max_hrm ?? v.max_hr) : null,
      meta_json: null,
    });
  }
  return out;
}

function addDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  return formatLocalDate(dt.getTime());
}

export async function syncXiaomi(cfg, { startDate = null, endDate = null, full = false, fetchImpl = fetch } = {}) {
  const xiaomiCfg = cfg?.lifelog?.xiaomi || {};
  const credPath = xiaomiCfg.credentialsFile;
  const creds = readXiaomiCredentials(credPath);
  if (!creds) {
    throw new Error(
      `Xiaomi credentials not found at ${credPath}. Run 'agent-memory lifelog xiaomi-login' to authenticate via QR code.`,
    );
  }

  const today = formatLocalDate();
  const effectiveEnd = endDate || today;

  const prevWmDate = withLifelogDb(cfg.lifelogDbPath, (db) => getMeta(db, "watermark:xiaomi:last_date"));
  let effectiveStart = startDate;
  if (!effectiveStart) {
    if (!full && prevWmDate) {
      // 3-day overlap handles overnight sleep and late band uploads cleanly
      effectiveStart = addDays(prevWmDate, -3);
    } else if (xiaomiCfg.startDate) {
      effectiveStart = xiaomiCfg.startDate;
    } else {
      effectiveStart = addDays(effectiveEnd, -30);
    }
  }
  if (effectiveStart > effectiveEnd) effectiveStart = effectiveEnd;

  const session = await authenticateXiaomiSession(creds, { credPath, fetchImpl });

  const startSec = Math.floor(new Date(`${effectiveStart}T00:00:00+08:00`).getTime() / 1000);
  const endSec = Math.floor(new Date(`${effectiveEnd}T23:59:59+08:00`).getTime() / 1000);

  const fetchKey = async (key) => {
    try {
      return await fetchXiaomiPaged(
        session,
        "/app/v1/data/get_fitness_data_by_time",
        { start_time: startSec, end_time: endSec, key },
        "data_list",
        { fetchImpl },
      );
    } catch (err) {
      if (key === "hrv" || key === "valid_stand" || key === "calories") {
        // Optional keys may not be supported on all band models/regions
        return [];
      }
      throw err;
    }
  };

  const [
    rawSleep,
    rawHr,
    rawRestingHr,
    rawAbnormalHr,
    rawSpo2,
    rawStress,
    rawHrv,
    rawSteps,
    rawCalories,
    rawStand,
    rawWorkouts,
  ] = await Promise.all([
    fetchKey("sleep"),
    fetchKey("heart_rate"),
    fetchKey("resting_heart_rate"),
    fetchKey("abnormal_heart_beat"),
    fetchKey("spo2"),
    fetchKey("stress"),
    fetchKey("hrv"),
    fetchKey("steps"),
    fetchKey("calories"),
    fetchKey("valid_stand"),
    fetchXiaomiPaged(
      session,
      "/app/v1/data/get_sport_records_by_time",
      { start_time: startSec, end_time: endSec, limit: 50 },
      "sport_records",
      { fetchImpl },
    ),
  ]);

  const sleepSessions = parseXiaomiSleepRecords(rawSleep);
  const healthSamples = [
    ...parseXiaomiHeartRateRecords(rawHr),
    ...parseXiaomiHeartRateRecords(rawRestingHr, { resting: true }),
    ...parseXiaomiHeartRateRecords(rawAbnormalHr, { abnormal: true }),
    ...parseXiaomiScalarRecords(rawSpo2, { metric: "spo2", valueKeys: ["spo2", "value"], unit: "%", min: 50, max: 100 }),
    ...parseXiaomiScalarRecords(rawStress, { metric: "stress", valueKeys: ["stress", "value"], unit: "score", min: 1, max: 100 }),
    ...parseXiaomiScalarRecords(rawHrv, { metric: "hrv", valueKeys: ["hrv", "rmssd", "value"], unit: "ms", min: 1, max: 300 }),
  ];
  const dailySummaries = parseXiaomiActivityRecords({ steps: rawSteps, calories: rawCalories, stand: rawStand });
  const workouts = parseXiaomiWorkouts(rawWorkouts);

  return withLifelogDb(cfg.lifelogDbPath, (db) => {
    const counts = {
      sleepSessions: upsertSleepSessions(db, sleepSessions),
      healthSamples: upsertHealthSamples(db, healthSamples),
      dailySummaries: upsertDailyHealthSummaries(db, dailySummaries),
      workouts: upsertWorkouts(db, workouts),
    };
    pruneOverlappingSleepSessions(db, { source: "xiaomi" });
    setMeta(db, "watermark:xiaomi:last_date", effectiveEnd);
    return {
      source: "xiaomi",
      region: session.region,
      range: { startDate: effectiveStart, endDate: effectiveEnd },
      ...counts,
    };
  });
}
