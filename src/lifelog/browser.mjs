/**
 * Cross-platform read-only incremental browser history collector for lifelog.
 * Supports Linux, macOS, and Windows across:
 *   - Chromium family: Chrome, Chromium, Brave, Edge, Vivaldi, Arc, BrowserOS
 *   - Gecko family: Firefox, Zen
 *   - Safari (macOS ~/Library/Safari/History.db, gracefully skipped with hint if Full Disk Access is missing)
 *
 * Always copies SQLite files to a private 0700 temp directory before reading read-only so live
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
const SAFARI_EPOCH_OFFSET_SEC = 978307200; // 2001-01-01T00:00:00Z

export function getBrowserRootsForPlatform(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const joinHome = (...parts) => path.join(homeDir, ...parts);

  if (platform === "darwin") {
    const appSupport = joinHome("Library", "Application Support");
    return {
      chromium: [
        { browser: "chrome", dir: path.join(appSupport, "Google", "Chrome") },
        { browser: "chromium", dir: path.join(appSupport, "Chromium") },
        { browser: "brave", dir: path.join(appSupport, "BraveSoftware", "Brave-Browser") },
        { browser: "edge", dir: path.join(appSupport, "Microsoft Edge") },
        { browser: "vivaldi", dir: path.join(appSupport, "Vivaldi") },
        { browser: "arc", dir: path.join(appSupport, "Arc", "User Data") },
        { browser: "browseros", dir: path.join(appSupport, "BrowserOS") },
        { browser: "browseros", dir: path.join(appSupport, "browser-claw") },
      ],
      firefox: [
        { browser: "firefox", dir: path.join(appSupport, "Firefox", "Profiles") },
        { browser: "zen", dir: path.join(appSupport, "zen", "Profiles") },
      ],
      safari: [
        { browser: "safari", profile: "Default", dbPath: joinHome("Library", "Safari", "History.db") },
      ],
    };
  }

  if (platform === "win32") {
    const localAppData = env?.LOCALAPPDATA?.trim() || joinHome("AppData", "Local");
    const appData = env?.APPDATA?.trim() || joinHome("AppData", "Roaming");
    return {
      chromium: [
        { browser: "chrome", dir: path.join(localAppData, "Google", "Chrome", "User Data") },
        { browser: "chromium", dir: path.join(localAppData, "Chromium", "User Data") },
        { browser: "brave", dir: path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data") },
        { browser: "edge", dir: path.join(localAppData, "Microsoft", "Edge", "User Data") },
        { browser: "vivaldi", dir: path.join(localAppData, "Vivaldi", "User Data") },
        { browser: "arc", dir: path.join(localAppData, "Arc", "User Data") },
        { browser: "browseros", dir: path.join(localAppData, "BrowserOS", "User Data") },
      ],
      firefox: [
        { browser: "firefox", dir: path.join(appData, "Mozilla", "Firefox", "Profiles") },
        { browser: "zen", dir: path.join(appData, "zen", "Profiles") },
      ],
      safari: [],
    };
  }

  // Linux / BSD XDG
  const xdgConfig = env?.XDG_CONFIG_HOME?.trim() ? expandHome(env.XDG_CONFIG_HOME.trim()) : joinHome(".config");
  return {
    chromium: [
      { browser: "chrome", dir: path.join(xdgConfig, "google-chrome") },
      { browser: "chromium", dir: path.join(xdgConfig, "chromium") },
      { browser: "brave", dir: path.join(xdgConfig, "BraveSoftware", "Brave-Browser") },
      { browser: "edge", dir: path.join(xdgConfig, "microsoft-edge") },
      { browser: "vivaldi", dir: path.join(xdgConfig, "vivaldi") },
      { browser: "browseros", dir: path.join(xdgConfig, "BrowserOS") },
      { browser: "browseros", dir: path.join(xdgConfig, "browser-claw") },
    ],
    firefox: [
      { browser: "firefox", dir: joinHome(".mozilla", "firefox") },
      { browser: "zen", dir: joinHome(".zen") },
    ],
    safari: [],
  };
}

export function chromiumTimeToUnixMs(webkitUs) {
  if (webkitUs === null || webkitUs === undefined) return null;
  const val = typeof webkitUs === "bigint" ? webkitUs : BigInt(Math.trunc(Number(webkitUs)));
  if (val <= CHROMIUM_EPOCH_OFFSET_US) return null;
  return Number((val - CHROMIUM_EPOCH_OFFSET_US) / 1000n);
}

export function unixMsToChromiumTime(unixMs) {
  return BigInt(Math.trunc(unixMs)) * 1000n + CHROMIUM_EPOCH_OFFSET_US;
}

export function safariTimeToUnixMs(cfSeconds) {
  const n = Number(cfSeconds);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round((n + SAFARI_EPOCH_OFFSET_SEC) * 1000);
}

export function unixMsToSafariTime(unixMs) {
  return unixMs / 1000 - SAFARI_EPOCH_OFFSET_SEC;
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

export function discoverBrowserProfiles(
  configuredProfiles = null,
  { platform = process.platform, env = process.env, homeDir = os.homedir() } = {},
) {
  if (Array.isArray(configuredProfiles) && configuredProfiles.length > 0) {
    return configuredProfiles
      .filter((p) => p && typeof p.path === "string" && p.path.trim())
      .map((p) => ({
        kind: p.kind === "firefox" ? "firefox" : p.kind === "safari" ? "safari" : "chromium",
        browser: String(p.browser || p.kind || "chromium"),
        profile: String(p.profile || path.basename(path.dirname(expandHome(p.path)))),
        dbPath: expandHome(p.path),
      }));
  }

  const roots = getBrowserRootsForPlatform(platform, env, homeDir);
  const found = [];
  const seenPaths = new Set();

  for (const entry of roots.chromium) {
    if (!fs.existsSync(entry.dir)) continue;
    let children;
    try {
      children = fs.readdirSync(entry.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory()) continue;
      if (child.name !== "Default" && !child.name.startsWith("Profile ")) continue;
      const historyPath = path.join(entry.dir, child.name, "History");
      if (fs.existsSync(historyPath) && !seenPaths.has(historyPath)) {
        seenPaths.add(historyPath);
        found.push({
          kind: "chromium",
          browser: entry.browser,
          profile: child.name,
          dbPath: historyPath,
        });
      }
    }
  }

  for (const entry of roots.firefox) {
    if (!fs.existsSync(entry.dir)) continue;
    let children;
    try {
      children = fs.readdirSync(entry.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory()) continue;
      const placesPath = path.join(entry.dir, child.name, "places.sqlite");
      if (fs.existsSync(placesPath) && !seenPaths.has(placesPath)) {
        seenPaths.add(placesPath);
        found.push({
          kind: "firefox",
          browser: entry.browser,
          profile: child.name,
          dbPath: placesPath,
        });
      }
    }
  }

  for (const entry of roots.safari) {
    if (fs.existsSync(entry.dbPath) && !seenPaths.has(entry.dbPath)) {
      seenPaths.add(entry.dbPath);
      found.push({
        kind: "safari",
        browser: entry.browser,
        profile: entry.profile,
        dbPath: entry.dbPath,
      });
    }
  }

  return found;
}

function copySqliteSnapshot(srcDbPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-browser-"));
  safeChmodSync(tmpDir, 0o700);
  const baseName = path.basename(srcDbPath);
  const destDbPath = path.join(tmpDir, baseName);
  try {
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
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    throw err;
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

export function readSafariHistoryRows(srcDbPath, { browser = "safari", profile = "Default", sinceMs = 0, stripQuery = true, excludeDomains = [] }) {
  const snap = copySqliteSnapshot(srcDbPath);
  try {
    const db = new DatabaseSync(snap.dbPath, { readOnly: true, timeout: 5000 });
    try {
      const sinceCf = sinceMs > 0 ? unixMsToSafariTime(sinceMs) : 0;
      const rows = db
        .prepare(`
          SELECT v.id AS visit_id, v.visit_time, v.title AS visit_title, i.url
          FROM history_visits v
          JOIN history_items i ON i.id = v.history_item
          WHERE v.visit_time > ?
          ORDER BY v.visit_time ASC
        `)
        .all(sinceCf);

      const visits = [];
      let maxVisitedMs = sinceMs;
      let skipped = 0;

      for (const row of rows) {
        const visitedMs = safariTimeToUnixMs(row.visit_time);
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
          title: typeof row.visit_title === "string" && row.visit_title.trim() ? row.visit_title.trim().slice(0, 300) : null,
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
        const readOpts = {
          browser: p.browser,
          profile: p.profile,
          sinceMs: prevWm,
          stripQuery,
          excludeDomains,
        };
        const res =
          p.kind === "firefox"
            ? readFirefoxHistoryRows(p.dbPath, readOpts)
            : p.kind === "safari"
              ? readSafariHistoryRows(p.dbPath, readOpts)
              : readChromiumHistoryRows(p.dbPath, readOpts);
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
        if (err?.code === "EACCES" || err?.code === "EPERM") {
          profileResults.push({
            browser: p.browser,
            profile: p.profile,
            skipped: true,
            reason: "permission_denied",
            hint:
              p.kind === "safari"
                ? "Grant Full Disk Access to your terminal/runtime to read Safari History.db"
                : `Permission denied reading ${p.dbPath}`,
          });
          continue;
        }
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
