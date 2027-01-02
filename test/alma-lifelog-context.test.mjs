import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  activate,
  areSleepSessionsOverlapping,
  buildLiveSummary,
  cleanBrowserTitle,
  dedupeSleepMinutes,
  extractTopDomains,
  formatLifelogTag,
  formatLocalDate,
  hasSleepStages,
  isUsefulDomain,
  LIFELOG_LIVE_HINT,
  normalizeAppName,
  normalizeDomain,
  shouldThrottleInjection,
} from "../extensions/alma-lifelog-context/main.ts";
import { openLifelogDb } from "../src/lifelog/store.mjs";

function makeTempDir(prefix = "agent-memory-alma-plugin-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("dedupeSleepMinutes prefers staged sleep session over overlapping coarse multi-device record", () => {
  const base = new Date(2027, 0, 2, 1, 0, 0, 0).getTime();
  const staged = {
    id: "band-night",
    source: "xiaomi",
    start_at_ms: base,
    end_at_ms: base + 7 * 60 * 60 * 1000,
    duration_minutes: 420,
    asleep_minutes: 400,
    deep_minutes: 90,
    light_minutes: 220,
    rem_minutes: 90,
    score: 86,
    stages_json: JSON.stringify([{ stage: "deep", start: base, end: base + 60 * 60 * 1000 }]),
  };
  const coarsePhone = {
    id: "phone-night",
    source: "xiaomi",
    start_at_ms: base - 10 * 60 * 1000,
    end_at_ms: base + 7 * 60 * 60 * 1000 + 20 * 60 * 1000,
    duration_minutes: 450,
    asleep_minutes: 450,
    stages_json: null,
  };
  const nap = {
    id: "band-nap",
    source: "xiaomi",
    start_at_ms: base + 12 * 60 * 60 * 1000,
    end_at_ms: base + 12 * 60 * 60 * 1000 + 40 * 60 * 1000,
    duration_minutes: 40,
    asleep_minutes: 35,
    stages_json: null,
  };

  assert.equal(hasSleepStages(staged), true);
  assert.equal(hasSleepStages(coarsePhone), false);
  assert.equal(areSleepSessionsOverlapping(staged, coarsePhone, 0.5), true);
  assert.equal(areSleepSessionsOverlapping(staged, nap, 0.5), false);

  // Coarse record passed first to ensure ranking does not depend on input order.
  const res = dedupeSleepMinutes([coarsePhone, staged, nap]);
  assert.equal(res.keptCount, 2);
  assert.equal(res.totalAsleep, 435);
  assert.equal(res.lastWakeMs, nap.end_at_ms);
});

test("dedupeSleepMinutes treats awake-only stages_json as unstaged", () => {
  const base = new Date(2027, 0, 2, 2, 0, 0, 0).getTime();
  const awakeOnly = {
    id: "coarse-awake",
    start_at_ms: base,
    end_at_ms: base + 6 * 60 * 60 * 1000,
    asleep_minutes: 360,
    stages_json: JSON.stringify([{ stage: "awake" }]),
  };
  const stagedByJson = {
    id: "staged-json",
    start_at_ms: base,
    end_at_ms: base + 6 * 60 * 60 * 1000,
    asleep_minutes: 330,
    stages_json: JSON.stringify([{ stage: "light" }, { stage: "rem" }]),
  };

  assert.equal(hasSleepStages(awakeOnly), false);
  assert.equal(hasSleepStages(stagedByJson), true);

  const res = dedupeSleepMinutes([awakeOnly, stagedByJson]);
  assert.equal(res.keptCount, 1);
  assert.equal(res.totalAsleep, 330);
});

test("domain normalization and filtering strips www, drops noisy/auth/url entries, and caps at Top 3", () => {
  assert.equal(normalizeDomain("WWW.GitHub.COM "), "github.com");

  for (const blocked of [
    "",
    "localhost",
    "127.0.0.1",
    "::1",
    "newtab",
    "extensions",
    "settings",
    "accounts.google.com",
    "challenges.cloudflare.com",
    "auth.example.com",
    "login.example.com",
    "sso.corp.example.com",
    "oauth.service.dev",
    "github.com/lynimbus/agent-memory",
    "example.com?token=secret",
  ]) {
    assert.equal(isUsefulDomain(blocked), false, `expected "${blocked}" to be filtered out`);
  }

  for (const allowed of ["github.com", "www.nixos.org", "news.ycombinator.com"]) {
    assert.equal(isUsefulDomain(allowed), true, `expected "${allowed}" to be allowed`);
  }

  const top = extractTopDomains(
    [
      { domain: "localhost" },
      { domain: "www.github.com" },
      { domain: "github.com" },
      { domain: "auth.github.com" },
      { domain: "challenges.cloudflare.com" },
      { domain: "search.nixos.org" },
      { domain: "www.reddit.com" },
      { domain: "news.ycombinator.com" },
    ],
    3,
  );
  assert.deepEqual(top, ["github.com", "search.nixos.org", "reddit.com"]);
});

test("normalizeAppName and cleanBrowserTitle normalize desktop apps and browser page titles", () => {
  assert.equal(normalizeAppName("browseros", "GitHub - BrowserOS neo"), "BrowserOS");
  assert.equal(normalizeAppName("chromium-browser", ""), "BrowserOS");
  assert.equal(normalizeAppName("com.mitchellh.ghostty", "zsh"), "Ghostty");
  assert.equal(normalizeAppName("linuxqq", "QQ"), "QQ");
  assert.equal(normalizeAppName("steam_app_1234", "Grand Theft Auto VI"), "GTA6");
  assert.equal(normalizeAppName("org.prismlauncher.PrismLauncher", ""), "Minecraft");
  assert.equal(normalizeAppName("dev.cursor.Cursor", ""), "VSCode");
  assert.equal(normalizeAppName("org.example.CustomApp", ""), "CustomApp");

  assert.equal(cleanBrowserTitle("(3) Pull Requests - BrowserOS neo"), "Pull Requests");
  assert.equal(cleanBrowserTitle("New Tab - Google Chrome"), "");
  assert.equal(cleanBrowserTitle("新标签页 - BrowserOS"), "");
  assert.equal(cleanBrowserTitle("A very long article title that exceeds twenty two chars"), "A very long article t…");
});

test("shouldThrottleInjection skips unchanged summary within window and allows changes or expired window", () => {
  const t0 = 1_700_000_000_000;
  const prev = { summary: "刚才:Ghostty · 近30m:Ghostty 12m", at: t0 };

  assert.equal(shouldThrottleInjection(undefined, prev.summary, t0, 10), false);
  assert.equal(shouldThrottleInjection(prev, prev.summary, t0 + 9 * 60 * 1000, 10), true);
  assert.equal(shouldThrottleInjection(prev, prev.summary, t0 + 10 * 60 * 1000, 10), false);
  assert.equal(shouldThrottleInjection(prev, "刚才:BrowserOS", t0 + 2 * 60 * 1000, 10), false);
  assert.equal(shouldThrottleInjection(prev, prev.summary, t0 + 1000, 0), false);
});

test("buildLiveSummary generates end-to-end summary from real SQLite fixture and gates browser domains on recent browser activity", async () => {
  const tmpDir = makeTempDir();
  const dbPath = path.join(tmpDir, "lifelog.sqlite");
  try {
    const now = new Date(2027, 0, 2, 16, 30, 0, 0).getTime();
    const today = formatLocalDate(now);
    const db = openLifelogDb(dbPath);
    try {
      // Desktop sessions: alma (ignored) + BrowserOS (recent) + Ghostty (recent)
      const nowIso = new Date(now).toISOString();
      const insertDesktop = db.prepare(`
        INSERT INTO desktop_sessions (id, source, app_id, window_title, state, start_at, start_at_ms, end_at, end_at_ms, duration_seconds, date, updated_at)
        VALUES (?, 'desktop', ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
      `);
      insertDesktop.run(
        "d1",
        "alma",
        "Alma",
        new Date(now - 60_000).toISOString(),
        now - 60_000,
        nowIso,
        now,
        60,
        today,
        nowIso,
      );
      insertDesktop.run(
        "d2",
        "browseros",
        "(2) NixOS Search - BrowserOS neo",
        new Date(now - 10 * 60_000).toISOString(),
        now - 10 * 60_000,
        new Date(now - 2 * 60_000).toISOString(),
        now - 2 * 60_000,
        480,
        today,
        nowIso,
      );
      insertDesktop.run(
        "d3",
        "com.mitchellh.ghostty",
        "agent-memory",
        new Date(now - 25 * 60_000).toISOString(),
        now - 25 * 60_000,
        new Date(now - 10 * 60_000).toISOString(),
        now - 10 * 60_000,
        900,
        today,
        nowIso,
      );

      // Browser visits (including blocked & duplicate www domains)
      const insertVisit = db.prepare(`
        INSERT INTO browser_visits (id, source, browser, profile, url, domain, title, visited_at, visited_at_ms, date, ingested_at)
        VALUES (?, 'browser', 'browseros', 'Default', ?, ?, '', ?, ?, ?, ?)
      `);
      const visits = [
        ["v1", "https://search.nixos.org/packages", "search.nixos.org", now - 5 * 60_000],
        ["v2", "https://www.github.com/lynimbus", "www.github.com", now - 8 * 60_000],
        ["v3", "https://challenges.cloudflare.com/x", "challenges.cloudflare.com", now - 9 * 60_000],
        ["v4", "https://login.example.com/auth", "login.example.com", now - 10 * 60_000],
        ["v5", "https://localhost:3000/dev", "localhost", now - 11 * 60_000],
        ["v6", "https://news.ycombinator.com/item", "news.ycombinator.com", now - 12 * 60_000],
        ["v7", "https://extra.example.org/page", "extra.example.org", now - 15 * 60_000],
      ];
      for (const [id, url, domain, ts] of visits) {
        insertVisit.run(id, url, domain, new Date(ts).toISOString(), ts, today, nowIso);
      }

      // Sleep sessions: overlapping staged + coarse (must deduplicate to 420m = 7h)
      const sleepStart = new Date(2027, 0, 2, 1, 30, 0, 0).getTime();
      const sleepEnd = new Date(2027, 0, 2, 8, 30, 0, 0).getTime();
      const insertSleep = db.prepare(`
        INSERT INTO sleep_sessions (
          id, source, date, start_at, start_at_ms, end_at, end_at_ms,
          duration_minutes, asleep_minutes, deep_minutes, light_minutes, rem_minutes, score, stages_json, ingested_at
        ) VALUES (?, 'xiaomi', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertSleep.run(
        "s-staged",
        today,
        new Date(sleepStart).toISOString(),
        sleepStart,
        new Date(sleepEnd).toISOString(),
        sleepEnd,
        420,
        420,
        100,
        220,
        100,
        88,
        JSON.stringify([{ stage: "deep" }]),
        new Date(now).toISOString(),
      );
      insertSleep.run(
        "s-coarse",
        today,
        new Date(sleepStart - 5 * 60_000).toISOString(),
        sleepStart - 5 * 60_000,
        new Date(sleepEnd + 15 * 60_000).toISOString(),
        sleepEnd + 15 * 60_000,
        440,
        440,
        null,
        null,
        null,
        null,
        null,
        new Date(now).toISOString(),
      );

      // Daily steps + heart rate
      db.prepare(`
        INSERT INTO daily_health_summaries (id, source, date, steps, updated_at)
        VALUES ('dh1', 'xiaomi', ?, 6420, ?)
      `).run(today, new Date(now).toISOString());

      const hrTime = new Date(2027, 0, 2, 16, 15, 0, 0).getTime();
      db.prepare(`
        INSERT INTO health_samples (id, source, metric, date, recorded_at, recorded_at_ms, value, unit, ingested_at)
        VALUES ('hr1', 'xiaomi', 'heart_rate', ?, ?, ?, 71.6, 'bpm', ?)
      `).run(today, new Date(hrTime).toISOString(), hrTime, new Date(now).toISOString());
    } finally {
      db.close();
    }

    const withDomains = await buildLiveSummary(dbPath, { includeBrowserDomains: true, nowMs: now });
    assert.ok(withDomains, "expected non-null live summary");
    assert.match(withDomains, /刚才:BrowserOS\(NixOS Search\)/);
    assert.match(withDomains, /近30m:Ghostty 15m,BrowserOS 8m/);
    assert.match(withDomains, /常逛:search\.nixos\.org,github\.com,news\.ycombinator\.com/);
    assert.doesNotMatch(withDomains, /cloudflare|login\.example|localhost|extra\.example|\/packages/);
    assert.match(withDomains, /今日睡眠:7h\(08:30醒\)/);
    assert.match(withDomains, /步数:6420/);
    assert.match(withDomains, /心率:72\(16:15\)/);

    const withoutDomains = await buildLiveSummary(dbPath, { includeBrowserDomains: false, nowMs: now });
    assert.ok(withoutDomains);
    assert.doesNotMatch(withoutDomains, /常逛:/);

    // Delete browser desktop session so browser is not active in last 30m -> domains must be omitted even when enabled.
    const rw = new DatabaseSync(dbPath);
    rw.prepare("DELETE FROM desktop_sessions WHERE id = 'd2'").run();
    rw.close();

    const noBrowserActivity = await buildLiveSummary(dbPath, { includeBrowserDomains: true, nowMs: now });
    assert.ok(noBrowserActivity);
    assert.match(noBrowserActivity, /刚才:Ghostty/);
    assert.doesNotMatch(noBrowserActivity, /常逛:/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildLiveSummary degrades silently when DB is missing or corrupt", async () => {
  const tmpDir = makeTempDir();
  try {
    const missing = await buildLiveSummary(path.join(tmpDir, "does-not-exist.sqlite"));
    assert.equal(missing, null);

    const corruptPath = path.join(tmpDir, "corrupt.sqlite");
    fs.writeFileSync(corruptPath, "not a sqlite database");
    const corrupt = await buildLiveSummary(corruptPath);
    assert.equal(corrupt, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("activate wires chat.message.willSend, status bar toggle, preview command, and per-thread throttling without touching systemPrompt", async () => {
  const tmpDir = makeTempDir();
  const dbPath = path.join(tmpDir, "lifelog.sqlite");
  try {
    const now = Date.now();
    const today = formatLocalDate(now);
    const db = openLifelogDb(dbPath);
    try {
      const nowIso = new Date(now).toISOString();
      db.prepare(`
        INSERT INTO desktop_sessions (id, source, app_id, window_title, state, start_at, start_at_ms, end_at, end_at_ms, duration_seconds, date, updated_at)
        VALUES ('d1', 'desktop', 'com.mitchellh.ghostty', 'zsh', 'active', ?, ?, ?, ?, 300, ?, ?)
      `).run(new Date(now - 300_000).toISOString(), now - 300_000, new Date(now - 10_000).toISOString(), now - 10_000, today, nowIso);
    } finally {
      db.close();
    }

    const store = new Map([
      ["lifelogContext.enabled", true],
      ["lifelogContext.includeBrowserDomains", true],
      ["lifelogContext.throttleMinutes", 10],
      ["lifelogContext.dbPath", dbPath],
    ]);
    const handlers = new Map();
    const commands = new Map();
    const notifications = [];
    const statusItem = {
      text: "",
      tooltip: "",
      command: "",
      shown: false,
      disposed: false,
      show() {
        this.shown = true;
      },
      dispose() {
        this.disposed = true;
      },
    };

    const plugin = await activate({
      id: "lifelog-context",
      logger: { info() {}, warn() {} },
      settings: {
        get: (k, def) => (store.has(k) ? store.get(k) : def),
        update: async (k, v) => {
          store.set(k, v);
        },
      },
      events: {
        on: (event, fn) => {
          handlers.set(event, fn);
          return { dispose() { handlers.delete(event); } };
        },
      },
      commands: {
        register: (id, def) => {
          commands.set(id, def);
          return { dispose() { commands.delete(id); } };
        },
      },
      ui: {
        createStatusBarItem: () => statusItem,
        showNotification: (msg) => notifications.push(msg),
      },
    });

    assert.equal(statusItem.shown, true);
    assert.equal(statusItem.text, "Lifelog: ON");
    assert.equal(statusItem.command, "lifelog-context.toggle");

    const willSend = handlers.get("chat.message.willSend");
    assert.equal(typeof willSend, "function");

    // First send in thread-1 injects tag and leaves systemPrompt untouched.
    const out1 = { content: "hello", systemPrompt: "UNCHANGED" };
    await willSend({ threadId: "thread-1", content: "hello" }, out1);
    assert.equal(out1.systemPrompt, "UNCHANGED");
    assert.ok(out1.content.includes(formatLifelogTag("刚才:Ghostty · 近30m:Ghostty 5m")));
    assert.ok(out1.content.includes(LIFELOG_LIVE_HINT));

    // Second send in same thread with unchanged summary is throttled.
    const out2 = { content: "second" };
    await willSend({ threadId: "thread-1", content: "second" }, out2);
    assert.equal(out2.content, "second");

    // Different thread is not throttled.
    const out3 = { content: "other thread" };
    await willSend({ threadId: "thread-2", content: "other thread" }, out3);
    assert.ok(out3.content.includes("<lifelog-live"));

    // Preview command returns summary.
    const previewRes = await commands.get("preview").handler();
    assert.equal(previewRes.enabled, true);
    assert.match(previewRes.summary, /Ghostty/);

    // Toggle command turns plugin off and updates status bar.
    const toggleRes = await commands.get("toggle").handler();
    assert.equal(toggleRes.enabled, false);
    assert.equal(statusItem.text, "Lifelog: OFF");

    // When disabled, willSend skips injection.
    const out4 = { content: "after off" };
    await willSend({ threadId: "thread-3", content: "after off" }, out4);
    assert.equal(out4.content, "after off");

    plugin.dispose();
    assert.equal(statusItem.disposed, true);
    assert.equal(handlers.size, 0);
    assert.equal(commands.size, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
