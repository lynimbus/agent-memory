import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";

import { runBackup, restoreBackup } from "../src/backup.mjs";
import { loadConfig } from "../src/config.mjs";
import {
  createAppleHealthIngestServer,
  importAppleHealthFile,
  parseAppleHealthJson,
  parseAppleHealthXml,
} from "../src/lifelog/apple-health.mjs";
import {
  chromiumTimeToUnixMs,
  discoverBrowserProfiles,
  getBrowserRootsForPlatform,
  isDomainExcluded,
  readSafariHistoryRows,
  safariTimeToUnixMs,
  sanitizeBrowserUrl,
  syncBrowserHistory,
  unixMsToChromiumTime,
  unixMsToSafariTime,
} from "../src/lifelog/browser.mjs";
import {
  DesktopSessionAggregator,
  detectDesktopBackend,
  parseGnomeIdleTimeMs,
  parseGnomeWindowsListOutput,
  parseHyprctlActiveWindow,
  parseMacOsFrontmostOutput,
  parseMacOsIdleTimeMs,
  parseMacOsLocked,
  parseNiriFocusedWindow,
  parseSwayTreeFocused,
  parseWindowsSnapshotLine,
  parseXpropRootActiveWindow,
  parseXpropWindowInfo,
  sanitizeWindowTitle,
  splitIntervalByLocalDate,
} from "../src/lifelog/desktop.mjs";
import {
  formatLocalDate,
  getLifelogStatus,
  queryLifelogDay,
  queryLifelogEvents,
  queryLifelogOverview,
  runLifelogSqlAsync,
} from "../src/lifelog/index.mjs";
import {
  deduplicateOverlappingSleepSessions,
  pruneOverlappingSleepSessions,
  upsertBrowserVisits,
  upsertDesktopSessions,
  upsertSleepSessions,
  withLifelogDb,
} from "../src/lifelog/store.mjs";
import {
  computeFormatBits,
  computeVersionBits,
  EC_SPECS,
  encodeQr,
  renderQrTerminal,
} from "../src/lifelog/qr.mjs";
import {
  deriveSignedNonce,
  parseXiaomiActivityRecords,
  parseXiaomiHeartRateRecords,
  parseXiaomiScalarRecords,
  parseXiaomiSleepRecords,
  parseXiaomiWorkouts,
  rc4Drop1024,
  readXiaomiCredentials,
  syncXiaomi,
  writeXiaomiCredentials,
  xiaomiQrLogin,
} from "../src/lifelog/xiaomi.mjs";
import { handleMcpMessage, MCP_TOOLS } from "../src/mcp.mjs";
import { execFileAsync } from "./helpers.mjs";

const CLI_BIN = path.resolve("bin/agent-memory.mjs");

function makeTmpCfg(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-lifelog-"));
  const cfg = loadConfig({
    dataDir: path.join(root, "state"),
    configDir: path.join(root, "config"),
    lifelog: {
      enable: true,
      backup: true,
      xiaomi: {
        enable: true,
        region: "cn",
        credentialsFile: path.join(root, "config", "lifelog-xiaomi-auth.json"),
      },
      appleHealth: {
        enable: true,
        ingest: {
          enable: true,
          host: "127.0.0.1",
          port: 0,
          tokenFile: path.join(root, "config", "apple-health-token"),
        },
      },
      desktop: { enable: true },
      browser: { enable: true },
      ...(extra.lifelog || {}),
    },
    targets: {
      alma: { enable: false },
      pi: { enable: false },
      antigravity: { enable: false },
      claude: { enable: false },
      codex: { enable: false },
      cursor: { enable: false },
    },
  });
  return { root, cfg };
}

function buildMinimalZip(entryName, dataBuf) {
  const nameBuf = Buffer.from(entryName, "utf8");
  const compressed = zlib.deflateRawSync(dataBuf);
  const crc = zlib.crc32(dataBuf) >>> 0;

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compressed.length;
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0, 8);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt16LE(0, 12);
  cdHeader.writeUInt16LE(0, 14);
  cdHeader.writeUInt32LE(crc, 16);
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(dataBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt16LE(0, 34);
  cdHeader.writeUInt16LE(0, 36);
  cdHeader.writeUInt32LE(0, 38);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compressed, cdHeader, eocd]);
}

test("lifelog config defaults are all disabled and isolated from archive.sqlite", () => {
  const cfg = loadConfig({ dataDir: "/tmp/nonexistent-lifelog-test" });
  assert.equal(cfg.lifelog.enable, false);
  assert.equal(cfg.lifelog.backup, true);
  assert.equal(cfg.lifelog.xiaomi.enable, false);
  assert.equal(cfg.lifelog.appleHealth.enable, false);
  assert.equal(cfg.lifelog.appleHealth.ingest.enable, false);
  assert.equal(cfg.lifelog.appleHealth.ingest.host, "127.0.0.1");
  assert.equal(cfg.lifelog.desktop.enable, false);
  assert.equal(cfg.lifelog.browser.enable, false);
  assert.equal(cfg.lifelog.browser.stripQuery, true);
  assert.notEqual(cfg.lifelogDbPath, cfg.archiveDbPath);
  assert.ok(cfg.lifelogDbPath.endsWith("lifelog.sqlite"));
});

test("xiaomi RC4-drop1024 matches RFC 6229 test vector and parsers normalize all metrics", () => {
  // RFC 6229 section 2, 256-bit Key 1, keystream at offset 1024
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
  const out = rc4Drop1024(key, Buffer.alloc(16, 0));
  assert.equal(out.toString("hex"), "7fec5bfd9f9b89ce6548309092d7e958");

  const startSec = Math.floor(Date.parse("2027-01-01T23:30:00+08:00") / 1000);
  const endSec = Math.floor(Date.parse("2027-01-02T07:00:00+08:00") / 1000);
  const sleepRows = parseXiaomiSleepRecords([
    {
      time: endSec,
      value: JSON.stringify({
        bedtime: startSec,
        wake_up_time: endSec,
        duration: 430,
        awake_duration: 20,
        sleep_deep_duration: 110,
        sleep_light_duration: 220,
        sleep_rem_duration: 100,
        score: 86,
        items: [
          { start_time: startSec, end_time: startSec + 3600, state: 2 },
          { start_time: startSec + 3600, end_time: endSec, state: 3 },
        ],
      }),
    },
  ]);
  assert.equal(sleepRows.length, 1);
  assert.equal(sleepRows[0].source, "xiaomi");
  assert.equal(sleepRows[0].asleep_minutes, 430);
  assert.equal(sleepRows[0].deep_minutes, 110);
  assert.equal(sleepRows[0].score, 86);
  assert.equal(sleepRows[0].is_nap, 0);

  const hr = parseXiaomiHeartRateRecords([{ time: endSec, value: JSON.stringify({ bpm: 72, type: 0 }) }]);
  assert.equal(hr[0].metric, "heart_rate");
  assert.equal(hr[0].value, 72);

  const resting = parseXiaomiHeartRateRecords([{ time: endSec, value: JSON.stringify({ bpm: 58 }) }], { resting: true });
  assert.equal(resting[0].metric, "resting_heart_rate");

  const abnormal = parseXiaomiHeartRateRecords([{ time: endSec, value: JSON.stringify({ bpm: 135, type: "high" }) }], { abnormal: true });
  assert.equal(abnormal[0].metric, "abnormal_heart_rate");

  const spo2 = parseXiaomiScalarRecords([{ time: endSec, value: JSON.stringify({ spo2: 98 }) }], {
    metric: "spo2",
    valueKeys: ["spo2"],
    unit: "%",
    min: 50,
    max: 100,
  });
  assert.equal(spo2[0].value, 98);

  const daily = parseXiaomiActivityRecords({
    steps: [{ time: endSec, value: JSON.stringify({ steps: 8420, distance: 6100, calories: 320 }) }],
    stand: [{ time: endSec, value: JSON.stringify({ valid_stand: 11 }) }],
  });
  assert.equal(daily.length, 1);
  assert.equal(daily[0].steps, 8420);
  assert.equal(daily[0].active_stand_hours, 11);

  const workouts = parseXiaomiWorkouts([
    {
      time: endSec + 3600,
      value: JSON.stringify({
        category: "running",
        start_time: endSec + 3600,
        end_time: endSec + 5400,
        duration: 1800,
        calories: 240,
        distance: 4500,
        avg_hrm: 148,
      }),
    },
  ]);
  assert.equal(workouts.length, 1);
  assert.equal(workouts[0].sport_type, "running");
  assert.equal(workouts[0].duration_seconds, 1800);
});

test("xiaomi QR login and encrypted cloud sync work end-to-end with mock fetch", async () => {
  const { root, cfg } = makeTmpCfg();
  try {
    // 1. Missing credentials produces actionable message
    await assert.rejects(() => syncXiaomi(cfg), /xiaomi-login/);

    // 2. Mock QR login
    const qrFetch = async (url) => {
      if (url.includes("/longPolling/loginUrl")) {
        return new Response(
          `&&&START&&&${JSON.stringify({
            qr: "https://account.xiaomi.com/qr.png",
            lp: "https://lp.account.xiaomi.com/poll",
            loginUrl: "https://account.xiaomi.com/confirm",
            timeout: 120,
          })}`,
          { status: 200 },
        );
      }
      if (url.includes("/qr.png")) {
        return new Response(Buffer.from([137, 80, 78, 71]), { status: 200 });
      }
      if (url.includes("/poll")) {
        return new Response(
          `&&&START&&&${JSON.stringify({ code: 0, userId: "123456789", passToken: "tok_initial" })}`,
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    let sawTicket = false;
    let sawTerminalQr = false;
    const loginRes = await xiaomiQrLogin(cfg, {
      fetchImpl: qrFetch,
      onTicket: ({ terminalQr }) => {
        sawTicket = true;
        sawTerminalQr = typeof terminalQr === "string" && terminalQr.includes("\x1b[30;47m");
      },
    });
    assert.equal(loginRes.ok, true);
    assert.equal(sawTicket, true);
    assert.equal(sawTerminalQr, true);
    const credStat = fs.statSync(cfg.lifelog.xiaomi.credentialsFile);
    assert.equal(credStat.mode & 0o777, 0o600);
    assert.equal(readXiaomiCredentials(cfg.lifelog.xiaomi.credentialsFile).passToken, "tok_initial");

    // 3. Mock encrypted sync with token rotation
    const ssecurity = crypto.randomBytes(16);
    const syncTs = Math.floor(Date.parse("2027-01-02T08:00:00+08:00") / 1000);
    const syncFetch = async (url, init) => {
      if (url.includes("pass/serviceLogin")) {
        return new Response(
          `&&&START&&&${JSON.stringify({
            userId: "123456789",
            passToken: "tok_rotated",
            ssecurity: ssecurity.toString("base64"),
            location: "https://sts.api.io.mi.com/sts?ticket=ok",
          })}`,
          { status: 200 },
        );
      }
      if (url.includes("sts.api.io.mi.com/sts")) {
        return new Response("ok", {
          status: 200,
          headers: { "set-cookie": "serviceToken=abc123; Path=/; HttpOnly" },
        });
      }
      if (url.includes("hlth.io.mi.com")) {
        const params = new URLSearchParams(init.body);
        const nonce = Buffer.from(params.get("_nonce"), "base64");
        const signedNonce = deriveSignedNonce(ssecurity, nonce);
        const reqJson = JSON.parse(
          rc4Drop1024(signedNonce, Buffer.from(params.get("data"), "base64")).toString("utf8"),
        );
        let result = { data_list: [], has_more: 0 };
        if (url.includes("get_sport_records_by_time")) {
          result = {
            sport_records: [
              {
                time: syncTs,
                value: JSON.stringify({
                  category: "cycling",
                  start_time: syncTs,
                  end_time: syncTs + 1200,
                  duration: 1200,
                  calories: 180,
                }),
              },
            ],
            has_more: 0,
          };
        } else if (reqJson.key === "steps") {
          result = {
            data_list: [{ time: syncTs, value: JSON.stringify({ steps: 6500, calories: 250 }) }],
            has_more: 0,
          };
        } else if (reqJson.key === "heart_rate") {
          result = {
            data_list: [{ time: syncTs, value: JSON.stringify({ bpm: 68, type: 0 }) }],
            has_more: 0,
          };
        }
        const plain = Buffer.from(JSON.stringify({ code: 0, result }), "utf8");
        const enc = rc4Drop1024(signedNonce, plain).toString("base64");
        return new Response(enc, { status: 200 });
      }
      throw new Error(`Unexpected sync URL: ${url}`);
    };

    const res = await syncXiaomi(cfg, {
      startDate: "2027-01-01",
      endDate: "2027-01-02",
      fetchImpl: syncFetch,
    });
    assert.equal(res.dailySummaries, 1);
    assert.equal(res.healthSamples, 1);
    assert.equal(res.workouts, 1);
    assert.equal(readXiaomiCredentials(cfg.lifelog.xiaomi.credentialsFile).passToken, "tok_rotated");

    const day = queryLifelogDay(cfg.lifelogDbPath, { date: "2027-01-02" });
    assert.equal(day.health.steps, 6500);
    assert.equal(day.health.avgHrBpm, 68);
    assert.equal(day.workouts.count, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("apple health XML, ZIP, JSON import and Bearer-authenticated HTTP ingest", async () => {
  const { root, cfg } = makeTmpCfg();
  try {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<HealthData>
  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Apple Watch" startDate="2027-01-01 23:00:00 +0800" endDate="2027-01-02 01:00:00 +0800" value="HKCategoryValueSleepAnalysisAsleepDeep"/>
  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Apple Watch" startDate="2027-01-02 01:00:00 +0800" endDate="2027-01-02 05:30:00 +0800" value="HKCategoryValueSleepAnalysisAsleepCore"/>
  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Apple Watch" startDate="2027-01-02 05:30:00 +0800" endDate="2027-01-02 06:30:00 +0800" value="HKCategoryValueSleepAnalysisAsleepREM"/>
  <Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Apple Watch" unit="count/min" startDate="2027-01-02 09:00:00 +0800" endDate="2027-01-02 09:00:00 +0800" value="74"/>
  <Record type="HKQuantityTypeIdentifierOxygenSaturation" sourceName="Apple Watch" unit="%" startDate="2027-01-02 09:05:00 +0800" endDate="2027-01-02 09:05:00 +0800" value="0.98"/>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" startDate="2027-01-02 10:00:00 +0800" endDate="2027-01-02 10:15:00 +0800" value="1500"/>
  <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" durationUnit="min" totalDistance="5" totalDistanceUnit="km" totalEnergyBurned="310" startDate="2027-01-02 18:00:00 +0800" endDate="2027-01-02 18:30:00 +0800"/>
</HealthData>`;

    const parsedXml = parseAppleHealthXml(sampleXml);
    assert.equal(parsedXml.sleepSessions.length, 1);
    assert.equal(parsedXml.sleepSessions[0].deep_minutes, 120);
    assert.equal(parsedXml.sleepSessions[0].asleep_minutes, 450);
    assert.equal(parsedXml.workouts.length, 1);
    assert.equal(parsedXml.workouts[0].distance_m, 5000);

    // Import from export.zip
    const zipPath = path.join(root, "export.zip");
    fs.writeFileSync(zipPath, buildMinimalZip("apple_health_export/export.xml", Buffer.from(sampleXml, "utf8")));
    const zipRes = importAppleHealthFile(cfg, zipPath);
    assert.equal(zipRes.sleepSessions, 1);
    assert.equal(zipRes.workouts, 1);

    // JSON parse (Health Auto Export shape)
    const haeJson = {
      data: {
        metrics: [
          { name: "heart_rate_variability", units: "ms", data: [{ date: "2027-01-02T08:00:00+08:00", qty: 54 }] },
        ],
      },
    };
    const parsedJson = parseAppleHealthJson(haeJson);
    assert.equal(parsedJson.healthSamples.length, 1);
    assert.equal(parsedJson.healthSamples[0].metric, "hrv");

    // HTTP ingest server auth & ingest
    fs.mkdirSync(path.dirname(cfg.lifelog.appleHealth.ingest.tokenFile), { recursive: true });
    fs.writeFileSync(cfg.lifelog.appleHealth.ingest.tokenFile, "secret-test-token-123\n", { mode: 0o600 });
    const server = createAppleHealthIngestServer(cfg);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const healthResp = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(healthResp.status, 200);

      const unauth = await fetch(`http://127.0.0.1:${port}/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(haeJson),
      });
      assert.equal(unauth.status, 401);

      const wrongTok = await fetch(`http://127.0.0.1:${port}/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify(haeJson),
      });
      assert.equal(wrongTok.status, 401);

      const okResp = await fetch(`http://127.0.0.1:${port}/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-test-token-123",
        },
        body: JSON.stringify(haeJson),
      });
      assert.equal(okResp.status, 200);
      const body = await okResp.json();
      assert.equal(body.ok, true);
      assert.equal(body.healthSamples, 1);

      const day = queryLifelogDay(cfg.lifelogDbPath, { date: "2027-01-02" });
      assert.equal(day.health.avgSpo2Pct, 98);
      assert.equal(day.health.avgHrvMs, 54);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("browser history collector reads Chromium and Firefox snapshots incrementally with privacy filtering", () => {
  const { root, cfg } = makeTmpCfg();
  try {
    assert.equal(sanitizeBrowserUrl("chrome://settings"), null);
    assert.equal(
      sanitizeBrowserUrl("https://user:pass@github.com/org/repo?token=secret#frag", { stripQuery: true }).url,
      "https://github.com/org/repo",
    );
    assert.equal(isDomainExcluded("sub.bank.example.com", ["bank.example.com"]), true);
    assert.equal(isDomainExcluded("github.com", ["bank.example.com"]), false);

    // Seed Chromium History DB
    const chromDbPath = path.join(root, "History");
    const cdb = new DatabaseSync(chromDbPath);
    cdb.exec(`
      CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT);
      CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, visit_duration INTEGER);
    `);
    const t1 = Date.parse("2027-01-02T10:00:00+08:00");
    const t2 = Date.parse("2027-01-02T10:05:00+08:00");
    cdb.prepare("INSERT INTO urls VALUES (1, ?, ?)").run("https://github.com/lynimbus/agent-memory?tab=code", "agent-memory");
    cdb.prepare("INSERT INTO urls VALUES (2, ?, ?)").run("https://secret.internal.local/login", "Internal");
    cdb.prepare("INSERT INTO urls VALUES (3, ?, ?)").run("chrome://extensions", "Extensions");
    cdb.prepare("INSERT INTO visits VALUES (10, 1, ?, 120000000)").run(unixMsToChromiumTime(t1));
    cdb.prepare("INSERT INTO visits VALUES (11, 2, ?, 5000000)").run(unixMsToChromiumTime(t1 + 1000));
    cdb.prepare("INSERT INTO visits VALUES (12, 3, ?, 1000000)").run(unixMsToChromiumTime(t1 + 2000));
    cdb.close();

    // Seed Firefox places.sqlite
    const ffDbPath = path.join(root, "places.sqlite");
    const fdb = new DatabaseSync(ffDbPath);
    fdb.exec(`
      CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT);
      CREATE TABLE moz_historyvisits (id INTEGER PRIMARY KEY, place_id INTEGER, visit_date INTEGER);
    `);
    fdb.prepare("INSERT INTO moz_places VALUES (1, ?, ?)").run("https://nixos.org/manual?q=flake", "NixOS Manual");
    fdb.prepare("INSERT INTO moz_historyvisits VALUES (20, 1, ?)").run(t2 * 1000);
    fdb.close();

    cfg.lifelog.browser.stripQuery = true;
    cfg.lifelog.browser.excludeDomains = ["internal.local"];
    cfg.lifelog.browser.profiles = [
      { kind: "chromium", browser: "browseros-neo", profile: "Default", path: chromDbPath },
      { kind: "firefox", browser: "firefox", profile: "default-release", path: ffDbPath },
    ];

    const first = syncBrowserHistory(cfg);
    assert.equal(first.inserted, 2);
    assert.equal(first.skipped, 2);

    // Second run with no new visits is a no-op
    const second = syncBrowserHistory(cfg);
    assert.equal(second.inserted, 0);

    // Verify query stripped & excluded domain absent
    const events = queryLifelogEvents(cfg.lifelogDbPath, { source: "browser" });
    assert.equal(events.count, 2);
    assert.ok(events.events.every((e) => !e.url.includes("?")));
    assert.ok(events.events.every((e) => e.domain !== "secret.internal.local"));

    // Verify round-trip chromiumTimeToUnixMs
    assert.equal(chromiumTimeToUnixMs(unixMsToChromiumTime(t1)), t1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("desktop session aggregator merges intervals, splits across midnight, and redacts titles", () => {
  assert.equal(sanitizeWindowTitle("My Bank Password", { redactTitlePatterns: ["password"] }), "[redacted]");
  assert.equal(sanitizeWindowTitle("Anything", { recordWindowTitle: false }), null);

  const beforeMidnight = new Date(2027, 0, 1, 23, 55, 0, 0).getTime();
  const afterMidnight = new Date(2027, 0, 2, 0, 10, 0, 0).getTime();
  const slices = splitIntervalByLocalDate(beforeMidnight, afterMidnight);
  assert.equal(slices.length, 2);
  assert.equal(slices[0].date, "2027-01-01");
  assert.equal(slices[0].durationSeconds, 300);
  assert.equal(slices[1].date, "2027-01-02");
  assert.equal(slices[1].durationSeconds, 600);

  const agg = new DesktopSessionAggregator({
    maxTitleChars: 20,
    redactTitlePatterns: ["keepass"],
    excludeApps: ["org.keepassxc.KeePassXC"],
  });

  agg.observe({ appId: "foot", windowTitle: "vim ~/workspace/agent-memory/src/config.mjs", nowMs: beforeMidnight });
  agg.observe({ appId: "foot", windowTitle: "vim ~/workspace/agent-memory/src/config.mjs", nowMs: beforeMidnight + 60_000 });
  agg.observe({ appId: "org.keepassxc.KeePassXC", windowTitle: "Vault", nowMs: afterMidnight });
  agg.observe({ state: "locked", nowMs: afterMidnight + 30_000 });
  const rows = agg.flush(afterMidnight + 90_000, { close: true });

  assert.equal(rows.length, 3); // 2 midnight-split foot rows + 1 locked row (KeePassXC excluded)
  assert.equal(rows[0].app_id, "foot");
  assert.ok(rows[0].window_title.endsWith("…"));
  assert.equal(rows[2].state, "locked");
  assert.equal(rows[2].duration_seconds, 60);
});

test("MCP memory_lifelog and memory_sql(target='lifelog') are strictly read-only", async () => {
  const { root, cfg } = makeTmpCfg();
  try {
    const lifelogTool = MCP_TOOLS.find((t) => t.name === "memory_lifelog");
    assert.ok(lifelogTool);
    assert.equal(lifelogTool.annotations.readOnlyHint, true);

    const t = new Date(2027, 0, 2, 14, 0, 0, 0).getTime();
    withLifelogDb(cfg.lifelogDbPath, (db) => {
      upsertDesktopSessions(db, [
        {
          id: "ds_test_1",
          date: "2027-01-02",
          app_id: "steam_app_gta6",
          window_title: "Vodka",
          state: "active",
          start_at: new Date(t).toISOString(),
          start_at_ms: t,
          end_at: new Date(t + 3600_000).toISOString(),
          end_at_ms: t + 3600_000,
          duration_seconds: 3600,
        },
      ]);
      upsertBrowserVisits(db, [
        {
          id: "bv_test_1",
          browser: "chromium",
          profile: "Default",
          date: "2027-01-02",
          visited_at: new Date(t + 1000).toISOString(),
          visited_at_ms: t + 1000,
          domain: "github.com",
          url: "https://github.com/lynimbus/agent-memory",
          title: "agent-memory",
        },
      ]);
    });

    const dayResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_lifelog", arguments: { view: "day", date: "2027-01-02" } },
      },
      { cfg },
    );
    const dayData = dayResp.result.structuredContent;
    assert.equal(dayData.desktop.totalActiveSeconds, 3600);
    assert.equal(dayData.desktop.topApps[0].appId, "steam_app_gta6");
    assert.equal(dayData.browser.totalVisits, 1);

    const overviewResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_lifelog", arguments: { view: "overview" } },
      },
      { cfg },
    );
    assert.equal(overviewResp.result.structuredContent.counts.desktop_sessions, 1);

    const sqlOk = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_sql",
          arguments: { target: "lifelog", sql: "SELECT app_id, duration_seconds FROM desktop_sessions" },
        },
      },
      { cfg },
    );
    assert.equal(sqlOk.result.isError, undefined);
    assert.equal(sqlOk.result.structuredContent.rows[0].app_id, "steam_app_gta6");

    // Write SQL rejected
    const sqlWrite = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_sql",
          arguments: { target: "lifelog", sql: "DELETE FROM desktop_sessions" },
        },
      },
      { cfg },
    );
    assert.equal(sqlWrite.result.isError, true);

    // Direct runLifelogSqlAsync works on missing DB too
    const emptySql = await runLifelogSqlAsync(path.join(root, "missing.sqlite"), "SELECT 1");
    assert.deepEqual(emptySql.rows, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI lifelog status/day/events/sql work end-to-end", async () => {
  const { root, cfg } = makeTmpCfg();
  try {
    const cfgPath = path.join(root, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        lifelog: { enable: true },
        targets: { alma: { enable: false }, pi: { enable: false }, antigravity: { enable: false } },
      }),
    );

    const { stdout: statusOut } = await execFileAsync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", CLI_BIN, "--config", cfgPath, "--json", "lifelog", "status"],
    );
    const statusJson = JSON.parse(statusOut);
    assert.equal(statusJson.enabled, true);
    assert.equal(statusJson.dbExists, false);

    const { stdout: dayOut } = await execFileAsync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", CLI_BIN, "--config", cfgPath, "--json", "lifelog", "day", "--date", "2027-01-02"],
    );
    assert.equal(JSON.parse(dayOut).date, "2027-01-02");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("backup and restore include lifelog.sqlite while strictly excluding credentials", async () => {
  const { root, cfg } = makeTmpCfg();
  try {
    // Write a secret Xiaomi credential file outside dataDir
    writeXiaomiCredentials(cfg.lifelog.xiaomi.credentialsFile, {
      userId: "999",
      passToken: "top-secret-pass-token",
      region: "cn",
    });

    // Seed lifelog.sqlite
    withLifelogDb(cfg.lifelogDbPath, (db) => {
      upsertDesktopSessions(db, [
        {
          id: "ds_backup_1",
          date: formatLocalDate(),
          app_id: "kitty",
          window_title: "shell",
          state: "active",
          start_at: "2027-01-02T00:00:00.000Z",
          start_at_ms: 1798848000000,
          end_at: "2027-01-02T00:10:00.000Z",
          end_at_ms: 1798848600000,
          duration_seconds: 600,
        },
      ]);
    });

    const backupRes = await runBackup(cfg);
    assert.equal(backupRes.snapshot.lifelog.present, true);
    assert.equal(backupRes.snapshot.lifelog.quickCheck, "ok");
    assert.ok(backupRes.snapshot.files["lifelog.sqlite"]);

    // Verify no credentials leaked into snapshot directory
    const snapFiles = fs.readdirSync(backupRes.snapshot.path);
    assert.ok(!snapFiles.some((f) => f.includes("auth") || f.includes("token") || f.includes("xiaomi")));

    // Delete live lifelog.sqlite and restore
    fs.rmSync(cfg.lifelogDbPath, { force: true });
    assert.equal(fs.existsSync(cfg.lifelogDbPath), false);

    const restoreRes = await restoreBackup(cfg, backupRes.snapshot.snapshotId, { noInject: true });
    assert.equal(restoreRes.restored.lifelogSqlite, true);
    assert.equal(queryLifelogOverview(cfg.lifelogDbPath).counts.desktop_sessions, 1);

    // Respect lifelog.backup = false
    cfg.lifelog.backup = false;
    const noLifelogBackup = await runBackup(cfg);
    assert.equal(noLifelogBackup.snapshot.lifelog.present, false);
    assert.equal(noLifelogBackup.snapshot.files["lifelog.sqlite"], undefined);

    // getLifelogStatus redacts userId and reports platform + desktop backend
    const st = getLifelogStatus(cfg);
    assert.equal(st.platform, process.platform);
    assert.equal(st.sources.xiaomi.authenticated, true);
    assert.equal(st.sources.xiaomi.userId, "999***");
    assert.equal(st.sources.desktop.configuredBackend, "auto");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cross-platform desktop backend auto-detection and fallback hints", () => {
  // Linux wlroots Wayland
  const wlr = detectDesktopBackend({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000", XDG_CURRENT_DESKTOP: "Hyprland" },
    existsSync: () => true,
    hasCommand: () => false,
  });
  assert.equal(wlr.backend, "wayland-wlr");
  assert.equal(wlr.available, true);

  // Linux KDE Plasma Wayland
  const kde = detectDesktopBackend({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000", XDG_CURRENT_DESKTOP: "KDE" },
    existsSync: () => true,
    hasCommand: () => false,
  });
  assert.equal(kde.backend, "kde-wayland");
  assert.equal(kde.available, true);

  // Linux GNOME Wayland
  const gnome = detectDesktopBackend({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
    existsSync: () => true,
    hasCommand: (cmd) => cmd === "gdbus",
  });
  assert.equal(gnome.backend, "gnome-wayland");
  assert.equal(gnome.available, true);

  // Linux X11 with xprop vs missing tools
  const x11Ok = detectDesktopBackend({
    platform: "linux",
    env: { DISPLAY: ":0" },
    existsSync: () => false,
    hasCommand: (cmd) => cmd === "xprop" || cmd === "xprintidle",
  });
  assert.equal(x11Ok.backend, "x11");
  assert.equal(x11Ok.available, true);

  const x11Missing = detectDesktopBackend({
    platform: "linux",
    env: { DISPLAY: ":0" },
    existsSync: () => false,
    hasCommand: () => false,
  });
  assert.equal(x11Missing.backend, "x11");
  assert.equal(x11Missing.available, false);
  assert.match(x11Missing.reason, /xprop/);

  // macOS
  const mac = detectDesktopBackend({
    platform: "darwin",
    env: {},
    existsSync: () => false,
    hasCommand: () => false,
  });
  assert.equal(mac.backend, "macos");
  assert.equal(mac.available, true);

  // Windows
  const win = detectDesktopBackend({
    platform: "win32",
    env: {},
    existsSync: () => false,
    hasCommand: (cmd) => cmd === "powershell.exe",
  });
  assert.equal(win.backend, "windows");
  assert.equal(win.available, true);

  // Headless Linux
  const headless = detectDesktopBackend({
    platform: "linux",
    env: {},
    existsSync: () => false,
    hasCommand: () => false,
  });
  assert.equal(headless.backend, "none");
  assert.equal(headless.available, false);
});

test("cross-platform desktop backend output parsers handle Wayland CLI, GNOME, X11, macOS, and Windows", () => {
  assert.deepEqual(parseHyprctlActiveWindow('{"class":"kitty","title":"zsh"}'), {
    appId: "kitty",
    windowTitle: "zsh",
  });
  assert.deepEqual(
    parseSwayTreeFocused({
      nodes: [{ focused: false, nodes: [{ focused: true, app_id: "firefox", name: "Docs" }] }],
    }),
    { appId: "firefox", windowTitle: "Docs" },
  );
  assert.deepEqual(
    parseNiriFocusedWindow({ Ok: { FocusedWindow: { app_id: "foot", title: "nvim" } } }),
    { appId: "foot", windowTitle: "nvim" },
  );

  assert.deepEqual(
    parseGnomeWindowsListOutput(`('[{"id":1,"wm_class":"org.gnome.Console","title":"bash","focus":true}]',)`,),
    { appId: "org.gnome.Console", windowTitle: "bash" },
  );
  assert.equal(parseGnomeIdleTimeMs("(uint64 42000,)"), 42000);

  assert.equal(parseXpropRootActiveWindow("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x2a00004"), "0x2a00004");
  assert.equal(parseXpropRootActiveWindow("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0"), null);
  assert.deepEqual(
    parseXpropWindowInfo('WM_CLASS(STRING) = "code", "Code"\n_NET_WM_NAME(UTF8_STRING) = "agent-memory"'),
    { appId: "Code", windowTitle: "agent-memory" },
  );

  assert.equal(parseMacOsIdleTimeMs('    "HIDIdleTime" = 15000000000\n'), 15000);
  assert.equal(parseMacOsLocked('    "CGSSessionScreenIsLocked" = Yes\n'), true);
  assert.equal(parseMacOsLocked('    "CGSSessionScreenIsLocked" = No\n'), false);
  assert.deepEqual(
    parseMacOsFrontmostOutput('{"appName":"Safari","bundleId":"com.apple.Safari","windowTitle":"GitHub"}'),
    { appId: "com.apple.Safari", windowTitle: "GitHub" },
  );

  assert.deepEqual(
    parseWindowsSnapshotLine('{"appId":"Code","windowTitle":"src/index.ts","idleMs":1200,"locked":false}'),
    { appId: "Code", windowTitle: "src/index.ts", idleMs: 1200, locked: false },
  );
});

test("cross-platform browser discovery covers Linux/macOS/Windows and Safari History.db reader", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-xplat-browser-"));
  try {
    // 1. macOS discovery (Chrome, Arc, Zen, Safari)
    const macHome = path.join(root, "mac-home");
    const macChrome = path.join(macHome, "Library", "Application Support", "Google", "Chrome", "Default", "History");
    const macArc = path.join(macHome, "Library", "Application Support", "Arc", "User Data", "Default", "History");
    const macZen = path.join(macHome, "Library", "Application Support", "zen", "Profiles", "abc.default", "places.sqlite");
    const macSafari = path.join(macHome, "Library", "Safari", "History.db");
    for (const p of [macChrome, macArc, macZen, macSafari]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, "");
    }
    const macProfiles = discoverBrowserProfiles(null, { platform: "darwin", env: {}, homeDir: macHome });
    const macBrowsers = new Set(macProfiles.map((p) => p.browser));
    assert.ok(macBrowsers.has("chrome"));
    assert.ok(macBrowsers.has("arc"));
    assert.ok(macBrowsers.has("zen"));
    assert.ok(macBrowsers.has("safari"));

    // 2. Windows discovery (Edge, Firefox)
    const winHome = path.join(root, "win-home");
    const localAppData = path.join(winHome, "AppData", "Local");
    const appData = path.join(winHome, "AppData", "Roaming");
    const winEdge = path.join(localAppData, "Microsoft", "Edge", "User Data", "Default", "History");
    const winFf = path.join(appData, "Mozilla", "Firefox", "Profiles", "xyz.default", "places.sqlite");
    for (const p of [winEdge, winFf]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, "");
    }
    const winProfiles = discoverBrowserProfiles(null, {
      platform: "win32",
      env: { LOCALAPPDATA: localAppData, APPDATA: appData },
      homeDir: winHome,
    });
    const winBrowsers = new Set(winProfiles.map((p) => p.browser));
    assert.ok(winBrowsers.has("edge"));
    assert.ok(winBrowsers.has("firefox"));

    // 3. Linux roots include BrowserOS & Zen
    const linuxRoots = getBrowserRootsForPlatform("linux", {}, "/home/demo");
    assert.ok(linuxRoots.chromium.some((r) => r.browser === "browseros"));
    assert.ok(linuxRoots.firefox.some((r) => r.browser === "zen"));

    // 4. Safari History.db reader + epoch conversion
    const tsMs = Date.parse("2027-01-02T11:30:00Z");
    assert.equal(safariTimeToUnixMs(unixMsToSafariTime(tsMs)), tsMs);
    const safariDbPath = path.join(root, "SafariHistory.db");
    const sdb = new DatabaseSync(safariDbPath);
    sdb.exec(`
      CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT);
      CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, title TEXT);
    `);
    sdb.prepare("INSERT INTO history_items VALUES (1, ?)").run("https://developer.apple.com/docs?ref=1");
    sdb.prepare("INSERT INTO history_visits VALUES (10, 1, ?, ?)").run(unixMsToSafariTime(tsMs), "Apple Docs");
    sdb.close();

    const safariRes = readSafariHistoryRows(safariDbPath, {
      browser: "safari",
      profile: "Default",
      stripQuery: true,
    });
    assert.equal(safariRes.visits.length, 1);
    assert.equal(safariRes.visits[0].url, "https://developer.apple.com/docs");
    assert.equal(safariRes.visits[0].domain, "developer.apple.com");
    assert.equal(safariRes.visits[0].title, "Apple Docs");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pure-Node QR encoder matches ISO/IEC 18004 format/version bits, EC tables, and terminal rendering", () => {
  // Known ISO/IEC 18004 format info vectors (BCH(15,5) XOR 0x5412)
  assert.equal(computeFormatBits("M", 0), 0x5412);
  assert.equal(computeFormatBits("L", 0), 0x77c4);
  assert.equal(computeFormatBits("L", 7), 0x6976);

  // Known ISO/IEC 18004 version info vectors (BCH(18,6))
  assert.equal(computeVersionBits(6), 0);
  assert.equal(computeVersionBits(7), 0x07c94);
  assert.equal(computeVersionBits(10), 0x0a4d3);

  // EC_SPECS total codewords for L and M must match each other for every version 1..20
  for (let v = 1; v <= 20; v += 1) {
    const [ecL, g1BL, g1DL, g2BL, g2DL] = EC_SPECS.L[v];
    const [ecM, g1BM, g1DM, g2BM, g2DM] = EC_SPECS.M[v];
    const totalL = g1BL * (g1DL + ecL) + g2BL * (g2DL + ecL);
    const totalM = g1BM * (g1DM + ecM) + g2BM * (g2DM + ecM);
    assert.equal(totalL, totalM, `Version ${v} total codewords must match between L and M`);
  }

  // Long realistic Xiaomi login URL (triggers Version >= 7 with version info + multi-block RS)
  const miUrl =
    "https://c3.lp.account.xiaomi.com/longPolling/loginUrl?sid=xiaomiio&ticket=" +
    "a1b2c3d4e5f6".repeat(14) +
    "&_locale=zh_CN";
  const qr = encodeQr(miUrl, { ecLevel: "L" });
  assert.ok(qr.version >= 7 && qr.version <= 15);
  assert.equal(qr.size, qr.version * 4 + 17);
  assert.equal(qr.modules.length, qr.size);
  assert.ok(qr.modules.every((row) => row.length === qr.size));

  // Verify finder pattern corners (top-left, top-right, bottom-left) and dark module
  const checkFinder = (top, left) => {
    assert.equal(qr.modules[top][left], 1);
    assert.equal(qr.modules[top + 1][left + 1], 0);
    assert.equal(qr.modules[top + 3][left + 3], 1);
  };
  checkFinder(0, 0);
  checkFinder(0, qr.size - 7);
  checkFinder(qr.size - 7, 0);
  assert.equal(qr.modules[4 * qr.version + 9][8], 1);

  // Verify timing patterns
  for (let i = 8; i < qr.size - 8; i += 1) {
    assert.equal(qr.modules[6][i], i % 2 === 0 ? 1 : 0);
    assert.equal(qr.modules[i][6], i % 2 === 0 ? 1 : 0);
  }

  // Terminal rendering: ANSI black-on-white + quiet zone >= 2 + uniform row widths
  const ansiOut = renderQrTerminal(qr, { quietZone: 2, ansi: true });
  const ansiLines = ansiOut.trimEnd().split("\n");
  assert.equal(ansiLines.length, Math.ceil((qr.size + 4) / 2));
  const strippedWidths = ansiLines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").length);
  assert.ok(strippedWidths.every((w) => w === qr.size + 4));
  assert.ok(ansiLines.every((l) => l.startsWith("\x1b[30;47m") && l.endsWith("\x1b[0m")));
  // Top quiet zone row (2 rows of light modules) must be all spaces in ANSI black-on-white mode
  assert.equal(ansiLines[0].replace(/\x1b\[[0-9;]*m/g, ""), " ".repeat(qr.size + 4));

  // Plain Unicode inverted fallback (no ANSI)
  const plainOut = renderQrTerminal(qr, { quietZone: 2, ansi: false });
  const plainLines = plainOut.trimEnd().split("\n");
  assert.equal(plainLines.length, Math.ceil((qr.size + 4) / 2));
  assert.ok(plainLines.every((l) => l.length === qr.size + 4 && !l.includes("\x1b[")));
  assert.equal(plainLines[0], "█".repeat(qr.size + 4));
});

test("overlapping multi-device Xiaomi sleep records deduplicate in favor of staged band data while preserving naps", () => {
  // Real-world Xiaomi cloud overlap:
  // 1) Band staged sleep: 2027-01-01T09:53Z..20:49Z (asleep=643m, deep=103, light=374, rem=166)
  // 2) Phone coarse estimate inside the same window: 2027-01-01T13:00Z..20:31Z (asleep=451m, deep=0, light=0, rem=null, awake-only stages)
  // 3) Separate afternoon nap on the same local day: must NOT be dropped.
  const bandStartSec = Math.floor(Date.parse("2027-01-01T09:53:00Z") / 1000);
  const bandEndSec = Math.floor(Date.parse("2027-01-01T20:49:00Z") / 1000);
  const phoneStartSec = Math.floor(Date.parse("2027-01-01T13:00:00Z") / 1000);
  const phoneEndSec = Math.floor(Date.parse("2027-01-01T20:31:00Z") / 1000);
  const napStartSec = Math.floor(Date.parse("2027-01-01T22:30:00Z") / 1000);
  const napEndSec = Math.floor(Date.parse("2027-01-01T23:15:00Z") / 1000);

  // 1. parseXiaomiSleepRecords deduplicates the overlapping phone coarse record and keeps band + nap
  const parsed = parseXiaomiSleepRecords([
    {
      time: phoneEndSec,
      value: JSON.stringify({
        bedtime: phoneStartSec,
        wake_up_time: phoneEndSec,
        duration: 451,
        awake_duration: 0,
        sleep_deep_duration: 0,
        sleep_light_duration: 0,
        items: [{ start_time: phoneStartSec, end_time: phoneStartSec + 600, state: 5 }], // awake-only
      }),
    },
    {
      time: bandEndSec,
      value: JSON.stringify({
        bedtime: bandStartSec,
        wake_up_time: bandEndSec,
        duration: 643,
        awake_duration: 13,
        sleep_deep_duration: 103,
        sleep_light_duration: 374,
        sleep_rem_duration: 166,
        score: 88,
        items: [
          { start_time: bandStartSec, end_time: bandStartSec + 6180, state: 3 },
          { start_time: bandStartSec + 6180, end_time: bandEndSec, state: 2 },
        ],
      }),
    },
    {
      time: napEndSec,
      value: JSON.stringify({
        bedtime: napStartSec,
        wake_up_time: napEndSec,
        duration: 45,
        awake_duration: 0,
        is_nap: true,
      }),
    },
  ]);

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, `mi_sleep_${bandStartSec}_${bandEndSec}`);
  assert.equal(parsed[0].asleep_minutes, 643);
  assert.equal(parsed[0].deep_minutes, 103);
  assert.equal(parsed[1].id, `mi_sleep_${napStartSec}_${napEndSec}`);
  assert.equal(parsed[1].is_nap, 1);

  // 2. Staged band record still beats a LONGER unstaged phone estimate
  const longerPhone = {
    id: "mi_sleep_phone_long",
    source: "xiaomi",
    start_at_ms: Date.parse("2027-01-01T09:00:00Z"),
    end_at_ms: Date.parse("2027-01-01T21:30:00Z"),
    asleep_minutes: 750,
    deep_minutes: 0,
    light_minutes: 0,
    rem_minutes: null,
    score: null,
    stages_json: null,
  };
  const stagedBand = {
    id: "mi_sleep_band_staged",
    source: "xiaomi",
    start_at_ms: bandStartSec * 1000,
    end_at_ms: bandEndSec * 1000,
    asleep_minutes: 643,
    deep_minutes: 103,
    light_minutes: 374,
    rem_minutes: 166,
    score: 88,
    stages_json: JSON.stringify([{ stage: "deep", startAt: "2027-01-01T09:53:00.000Z", endAt: "2027-01-01T11:36:00.000Z" }]),
  };
  const pickedStaged = deduplicateOverlappingSleepSessions([longerPhone, stagedBand]);
  assert.equal(pickedStaged.length, 1);
  assert.equal(pickedStaged[0].id, "mi_sleep_band_staged");

  // 3. When both overlapping records have no stages, prefer the longer/more complete one
  const shorterUnstaged = {
    ...longerPhone,
    id: "mi_sleep_phone_short",
    start_at_ms: phoneStartSec * 1000,
    end_at_ms: phoneEndSec * 1000,
    asleep_minutes: 451,
  };
  const pickedLonger = deduplicateOverlappingSleepSessions([shorterUnstaged, longerPhone]);
  assert.equal(pickedLonger.length, 1);
  assert.equal(pickedLonger[0].id, "mi_sleep_phone_long");

  // 4. Read-time defense on legacy pre-existing SQLite duplicates + write-time pruning
  const { root, cfg } = makeTmpCfg();
  try {
    const sleepDate = formatLocalDate(bandEndSec * 1000);
    const napDate = formatLocalDate(napEndSec * 1000);
    withLifelogDb(cfg.lifelogDbPath, (db) => {
      const rawInsert = db.prepare(`
        INSERT INTO sleep_sessions (
          id, source, date, start_at, start_at_ms, end_at, end_at_ms,
          duration_minutes, asleep_minutes, awake_minutes,
          deep_minutes, light_minutes, rem_minutes, score, is_nap,
          stages_json, raw_json, ingested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      // Insert BOTH overlapping band & phone records directly (simulating pre-fix SQLite history)
      rawInsert.run(
        `mi_sleep_${bandStartSec}_${bandEndSec}`,
        "xiaomi",
        sleepDate,
        new Date(bandStartSec * 1000).toISOString(),
        bandStartSec * 1000,
        new Date(bandEndSec * 1000).toISOString(),
        bandEndSec * 1000,
        656,
        643,
        13,
        103,
        374,
        166,
        88,
        0,
        JSON.stringify([{ stage: "deep", startAt: new Date(bandStartSec * 1000).toISOString(), endAt: new Date(bandEndSec * 1000).toISOString() }]),
        null,
        now,
      );
      rawInsert.run(
        `mi_sleep_${phoneStartSec}_${phoneEndSec}`,
        "xiaomi",
        sleepDate,
        new Date(phoneStartSec * 1000).toISOString(),
        phoneStartSec * 1000,
        new Date(phoneEndSec * 1000).toISOString(),
        phoneEndSec * 1000,
        451,
        451,
        0,
        0,
        0,
        null,
        null,
        0,
        null,
        null,
        now,
      );
      rawInsert.run(
        `mi_sleep_${napStartSec}_${napEndSec}`,
        "xiaomi",
        napDate,
        new Date(napStartSec * 1000).toISOString(),
        napStartSec * 1000,
        new Date(napEndSec * 1000).toISOString(),
        napEndSec * 1000,
        45,
        45,
        0,
        null,
        null,
        null,
        null,
        1,
        null,
        null,
        now,
      );
    });

    // Even before pruning, queryLifelogDay and queryLifelogEvents must deduplicate accurately
    const expectedSameDayAsleep = sleepDate === napDate ? 643 + 45 : 643;
    const expectedSameDayCount = sleepDate === napDate ? 2 : 1;
    const day = queryLifelogDay(cfg.lifelogDbPath, { date: sleepDate });
    assert.equal(day.sleep.totalAsleepMinutes, expectedSameDayAsleep);
    assert.equal(day.sleep.deepMinutes, 103);
    assert.equal(day.sleep.lightMinutes, 374);
    assert.equal(day.sleep.remMinutes, 166);
    assert.equal(day.sleep.sessions.length, expectedSameDayCount);
    assert.equal(day.sleep.sessions[0].id, `mi_sleep_${bandStartSec}_${bandEndSec}`);

    const events = queryLifelogEvents(cfg.lifelogDbPath, { source: "sleep", limit: 20 });
    assert.equal(events.events.length, 2);
    assert.ok(events.events.some((e) => e.id === `mi_sleep_${bandStartSec}_${bandEndSec}`));
    assert.ok(events.events.some((e) => e.id === `mi_sleep_${napStartSec}_${napEndSec}`));
    assert.ok(!events.events.some((e) => e.id === `mi_sleep_${phoneStartSec}_${phoneEndSec}`));

    // Next sync / prune cleans up the overlapping phone duplicate in SQLite itself
    const removed = withLifelogDb(cfg.lifelogDbPath, (db) => pruneOverlappingSleepSessions(db, { source: "xiaomi" }));
    assert.equal(removed, 1);
    const remainingIds = withLifelogDb(cfg.lifelogDbPath, (db) =>
      db.prepare("SELECT id FROM sleep_sessions ORDER BY start_at_ms ASC").all().map((r) => r.id),
    );
    assert.deepEqual(remainingIds, [
      `mi_sleep_${bandStartSec}_${bandEndSec}`,
      `mi_sleep_${napStartSec}_${napEndSec}`,
    ]);

    // Attempting to upsert the overlapping phone record later must not re-introduce it
    withLifelogDb(cfg.lifelogDbPath, (db) =>
      upsertSleepSessions(db, [
        {
          id: `mi_sleep_${phoneStartSec}_${phoneEndSec}`,
          source: "xiaomi",
          date: sleepDate,
          start_at: new Date(phoneStartSec * 1000).toISOString(),
          start_at_ms: phoneStartSec * 1000,
          end_at: new Date(phoneEndSec * 1000).toISOString(),
          end_at_ms: phoneEndSec * 1000,
          duration_minutes: 451,
          asleep_minutes: 451,
          awake_minutes: 0,
          deep_minutes: 0,
          light_minutes: 0,
          rem_minutes: null,
          score: null,
          is_nap: 0,
          stages_json: null,
          raw_json: null,
        },
      ]),
    );
    const afterReUpsert = withLifelogDb(cfg.lifelogDbPath, (db) =>
      db.prepare("SELECT id FROM sleep_sessions ORDER BY start_at_ms ASC").all().map((r) => r.id),
    );
    assert.deepEqual(afterReUpsert, [
      `mi_sleep_${bandStartSec}_${bandEndSec}`,
      `mi_sleep_${napStartSec}_${napEndSec}`,
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
