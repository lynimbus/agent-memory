/**
 * Read-only incremental browser history collector for lifelog.
 * Supports Chromium-based browsers (Chromium, Google Chrome, BrowserOS neo, Brave, Vivaldi, Edge)
 * and Firefox (places.sqlite). Copies SQLite files to a private temp dir before reading so live
 * browser databases are never locked or modified.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expandHome } from "../config.mjs";
import { safeChmodSync } from "../utils.mjs";
import { formatLocalDate, getMeta, setMeta, upsertBrowserVisits, withLifelogDb } from "./store.mjs";

const CHROMIUM_EPOCH_OFFSET_US = 11644473600000000n;

const DEFAULT_CHROMIUM_ROOTS = Object.freeze([
  { browser: "chromium", dir: "~/.config/chromium" },
  { browser: "chrome", dir: "~/.config/google-chrome" },
  { browser: "browseros-neo", dir: "~/.config/browser-claw" },
  { browser: "brave", dir: "~/.config/BraveSoftware/Brave-Browser" },
  { browser: "vivaldi", dir: "~/.config/vivaldi" },
  { browser: "edge", dir: "~/.config/microsoft-edge" },
]);

const DEFAULT_FIREFOX_ROOTS = Object.freeze([
  { browser: "firefox", dir: "~/.mozilla/firefox" },
]);

export function chromiumTimeToUnixMs(webkitUs) {
  if (webkitUs === null || webkitUs === undefined) return null;
  const val = typeof webkitUs === "bigint" ? webkitUs : BigInt(Math.trunc(Number(webkitUs)));
  if (val <= CHROMIUM_EPOCH_OFFSET_US) return null;
  return Number((val - CHROMIUM_EPOCH_OFFSET_US) / 1000n);
}

export function unixMsToChromiumTime(unixMs) {
  return BigInt(Math.trunc(unixMs)) * 1000n + CHROMIUM_EPOCH_OFFSET_US;
}

export function sanitizeBrowserUrl(rawUrl, { stripQuery = true } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    return null;
  }
  const domain = parsed.hostname.toLowerCase();
  if (!domain) return null;
  if (stripQuery) {
    parsed.search = "";
    parsed.hash = "";
  }
  // Never store embedded URL credentials
  parsed.username = "";
  parsed.password = "";
  return {
    domain,
    url: parsed.toString(),
  };
}

export function isDomainExcluded(domain, excludeDomains = []) {
  if (!domain || !Array.isArray(excludeDomains) || excludeDomains.length === 0) return false;
  const host = String(domain).trim().toLowerCase();
  for (const raw of excludeDomains) {
    const pattern = String(raw || "").trim().toLowerCase().replace(/^\*\./, "").replace(/^\./, "");
    if (!pattern) continue;
    if (host === pattern || host.endsWith(`.${pattern}`)) return true;
  }
  return false;
}

export function discoverBrowserProfiles(configuredProfiles = null) {
  if (Array.isArray(configuredProfiles) && configuredProfiles.length > 0) {
    return configuredProfiles
      .filter((p) => p && typeof p.path === "string" && p.path.trim())
      .map((p) => ({
        kind: p.kind === "firefox" ? "firefox" : "chromium",
        browser: String(p.browser || (p.kind === "firefox" ? "firefox" : "chromium")),
        profile: String(p.profile || path.basename(path.dirname(expandHome(p.path)))),
        dbPath: expandHome(p.path),
      }));
  }

  const found = [];
  for (const entry of DEFAULT_CHROMIUM_ROOTS) {
    const root = expandHome(entry.dir);
    if (!fs.existsSync(root)) continue;
    let children;
    try {
      children = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory()) continue;
      if (child.name !== "Default" && !child.name.startsWith("Profile ")) continue;
      const historyPath = path.join(root, child.name, "History");
      if (fs.existsSync(historyPath)) {
        found.push({
          kind: "chromium",
          browser: entry.browser,
          profile: child.name,
          dbPath: historyPath,
        });
      }
    }
  }

  for (const entry of DEFAULT_FIREFOX_ROOTS) {
    const root = expandHome(entry.dir);
    if (!fs.existsSync(root)) continue;
    let children;
    try {
      children = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory()) continue;
      const placesPath = path.join(root, child.name, "places.sqlite");
      if (fs.existsSync(placesPath)) {
        found.push({
          kind: "firefox",
          browser: entry.browser,
          profile: child.name,
          dbPath: placesPath,
        });
      }
    }
  }

  return found;
}

function copySqliteSnapshot(srcDbPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-browser-"));
  safeChmodSync(tmpDir, 0o700);
  const baseName = path.basename(srcDbPath);
  const destDbPath = path.join(tmpDir, baseName);
  fs.copyFileSync(srcDbPath, destDbPath);
  safeChmodSync(destDbPath, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${srcDbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      try {
        fs.copyFileSync(sidecar, `${destDbPath}${suffix}`);
        safeChmodSync(`${destDbPath}${suffix}`, 0o600);
      } catch {
        // Ignore transient sidecar races
      }
    }
  }
  return {
    dbPath: destDbPath,
    cleanup: () => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    },
  };
}

function makeVisitId(browser, profile, visitIdOrTs, url) {
  const digest = crypto
    .createHash("sha256")
    .update(`${browser}\0${profile}\0${visitIdOrTs}\0${url}`)
    .digest("hex")
    .slice(0, 20);
  return `bv_${digest}`;
}

export function readChromiumHistoryRows(srcDbPath, { browser, profile, sinceMs = 0, stripQuery = true, excludeDomains = [] }) {
  const snap = copySqliteSnapshot(srcDbPath);
  try {
    const db = new DatabaseSync(snap.dbPath, { readOnly: true, timeout: 5000 });
    try {
      const sinceWebkit = sinceMs > 0 ? unixMsToChromiumTime(sinceMs) : 0n;
      const stmt = db.prepare(`
          SELECT v.id AS visit_id, v.visit_time, v.visit_duration, u.url, u.title
          FROM visits v
          JOIN urls u ON u.id = v.url
          WHERE v.visit_time > ?
          ORDER BY v.visit_time ASC
        `);
      stmt.setReadBigInts(true);
      const rows = stmt.all(sinceWebkit);

      const visits = [];
      let maxVisitedMs = sinceMs;
      let skipped = 0;

      for (const row of rows) {
        const visitedMs = chromiumTimeToUnixMs(row.visit_time);
        if (!visitedMs || !Number.isFinite(visitedMs)) {
          skipped += 1;
          continue;
        }
        if (visitedMs > maxVisitedMs) maxVisitedMs = visitedMs;
        const sanitized = sanitizeBrowserUrl(row.url, { stripQuery });
        if (!sanitized || isDomainExcluded(sanitized.domain, excludeDomains)) {
          skipped += 1;
          continue;
        }
        const durationSec =
          Number.isFinite(Number(row.visit_duration)) && Number(row.visit_duration) > 0
            ? Math.round(Number(row.visit_duration) / 1_000_000)
            : null;
        visits.push({
          id: makeVisitId(browser, profile, row.visit_id ?? visitedMs, sanitized.url),
          source: "browser",
          browser,
          profile,
          date: formatLocalDate(visitedMs),
          visited_at: new Date(visitedMs).toISOString(),
          visited_at_ms: visitedMs,
          domain: sanitized.domain,
          url: sanitized.url,
          title: typeof row.title === "string" && row.title.trim() ? row.title.trim().slice(0, 300) : null,
          duration_seconds: durationSec,
        });
      }
      return { visits, maxVisitedMs, scanned: rows.length, skipped };
    } finally {
      try { db.close(); } catch {}
    }
  } finally {
    snap.cleanup();
  }
}

export function readFirefoxHistoryRows(srcDbPath, { browser, profile, sinceMs = 0, stripQuery = true, excludeDomains = [] }) {
  const snap = copySqliteSnapshot(srcDbPath);
  try {
    const db = new DatabaseSync(snap.dbPath, { readOnly: true, timeout: 5000 });
    try {
      const sinceUs = sinceMs > 0 ? Math.trunc(sinceMs) * 1000 : 0;
      const rows = db
        .prepare(`
          SELECT v.id AS visit_id, v.visit_date, p.url, p.title
          FROM moz_historyvisits v
          JOIN moz_places p ON p.id = v.place_id
          WHERE v.visit_date > ?
          ORDER BY v.visit_date ASC
        `)
        .all(sinceUs);

      const visits = [];
      let maxVisitedMs = sinceMs;
      let skipped = 0;

      for (const row of rows) {
        const visitedMs = Math.trunc(Number(row.visit_date) / 1000);
        if (!visitedMs || !Number.isFinite(visitedMs) || visitedMs <= 0) {
          skipped += 1;
          continue;
        }
        if (visitedMs > maxVisitedMs) maxVisitedMs = visitedMs;
        const sanitized = sanitizeBrowserUrl(row.url, { stripQuery });
        if (!sanitized || isDomainExcluded(sanitized.domain, excludeDomains)) {
          skipped += 1;
          continue;
        }
        visits.push({
          id: makeVisitId(browser, profile, row.visit_id ?? visitedMs, sanitized.url),
          source: "browser",
          browser,
          profile,
          date: formatLocalDate(visitedMs),
          visited_at: new Date(visitedMs).toISOString(),
          visited_at_ms: visitedMs,
          domain: sanitized.domain,
          url: sanitized.url,
          title: typeof row.title === "string" && row.title.trim() ? row.title.trim().slice(0, 300) : null,
          duration_seconds: null,
        });
      }
      return { visits, maxVisitedMs, scanned: rows.length, skipped };
    } finally {
      try { db.close(); } catch {}
    }
  } finally {
    snap.cleanup();
  }
}

export function syncBrowserHistory(cfg, { full = false } = {}) {
  const browserCfg = cfg?.lifelog?.browser || {};
  const stripQuery = browserCfg.stripQuery !== false;
  const excludeDomains = Array.isArray(browserCfg.excludeDomains) ? browserCfg.excludeDomains : [];
  const profiles = discoverBrowserProfiles(browserCfg.profiles);

  if (profiles.length === 0) {
    return { source: "browser", profilesScanned: 0, inserted: 0, skipped: 0, profiles: [] };
  }

  return withLifelogDb(cfg.lifelogDbPath, (db) => {
    let totalInserted = 0;
    let totalSkipped = 0;
    const profileResults = [];

    for (const p of profiles) {
      if (!fs.existsSync(p.dbPath)) {
        profileResults.push({ browser: p.browser, profile: p.profile, skipped: true, reason: "not_found" });
        continue;
      }
      const wmKey = `watermark:browser:${crypto.createHash("sha256").update(p.dbPath).digest("hex").slice(0, 12)}`;
      const prevWm = full ? 0 : Number(getMeta(db, wmKey) || 0);
      try {
        const res =
          p.kind === "firefox"
            ? readFirefoxHistoryRows(p.dbPath, {
                browser: p.browser,
                profile: p.profile,
                sinceMs: prevWm,
                stripQuery,
                excludeDomains,
              })
            : readChromiumHistoryRows(p.dbPath, {
                browser: p.browser,
                profile: p.profile,
                sinceMs: prevWm,
                stripQuery,
                excludeDomains,
              });
        const inserted = upsertBrowserVisits(db, res.visits);
        if (res.maxVisitedMs > prevWm) {
          setMeta(db, wmKey, String(res.maxVisitedMs));
        }
        totalInserted += inserted;
        totalSkipped += res.skipped;
        profileResults.push({
          browser: p.browser,
          profile: p.profile,
          scanned: res.scanned,
          inserted,
          skipped: res.skipped,
        });
      } catch (err) {
        profileResults.push({
          browser: p.browser,
          profile: p.profile,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      source: "browser",
      profilesScanned: profiles.length,
      inserted: totalInserted,
      skipped: totalSkipped,
      profiles: profileResults,
    };
  });
}
