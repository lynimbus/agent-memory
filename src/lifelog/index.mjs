/**
 * Lifelog subsystem facade: status, sync orchestration, day/events queries, and SQLite access.
 */

import fs from "node:fs";

import { isEnabled } from "../config.mjs";
import { withLock } from "../utils.mjs";
import { createAppleHealthIngestServer, importAppleHealthFile } from "./apple-health.mjs";
import { discoverBrowserProfiles, syncBrowserHistory } from "./browser.mjs";
import { detectDesktopBackend, resolveWaylandSocketPath, startDesktopWatcher } from "./desktop.mjs";
import { formatLocalDate, queryLifelogDay, queryLifelogEvents, queryLifelogOverview, runLifelogSqlAsync } from "./store.mjs";
import { readXiaomiCredentials, syncXiaomi, xiaomiQrLogin } from "./xiaomi.mjs";

export {
  createAppleHealthIngestServer,
  detectDesktopBackend,
  formatLocalDate,
  importAppleHealthFile,
  queryLifelogDay,
  queryLifelogEvents,
  queryLifelogOverview,
  runLifelogSqlAsync,
  startDesktopWatcher,
  xiaomiQrLogin,
};

export function getLifelogStatus(cfg) {
  const ll = cfg?.lifelog || {};
  const enabled = isEnabled(ll, false);
  const overview = queryLifelogOverview(cfg.lifelogDbPath);

  const xiaomiCredPath = ll.xiaomi?.credentialsFile || null;
  const xiaomiCreds = xiaomiCredPath ? readXiaomiCredentials(xiaomiCredPath) : null;
  const ahTokenPath = ll.appleHealth?.ingest?.tokenFile || null;
  const waylandSocket = resolveWaylandSocketPath();
  const desktopProbe = detectDesktopBackend({ configuredBackend: ll.desktop?.backend || "auto" });
  const browserProfiles = discoverBrowserProfiles(ll.browser?.profiles);

  return {
    enabled,
    platform: process.platform,
    backup: ll.backup !== false,
    dbPath: cfg.lifelogDbPath,
    dbExists: overview.exists,
    counts: overview.counts,
    dateRange: overview.dateRange,
    watermarks: overview.watermarks,
    sources: {
      xiaomi: {
        enabled: enabled && isEnabled(ll.xiaomi, false),
        configured: isEnabled(ll.xiaomi, false),
        region: ll.xiaomi?.region || "cn",
        credentialsFile: xiaomiCredPath,
        authenticated: Boolean(xiaomiCreds),
        userId: xiaomiCreds?.userId ? `${xiaomiCreds.userId.slice(0, 3)}***` : null,
      },
      appleHealth: {
        enabled: enabled && isEnabled(ll.appleHealth, false),
        configured: isEnabled(ll.appleHealth, false),
        ingestEnabled: enabled && isEnabled(ll.appleHealth, false) && isEnabled(ll.appleHealth?.ingest, false),
        ingestHost: ll.appleHealth?.ingest?.host || "127.0.0.1",
        ingestPort: ll.appleHealth?.ingest?.port || 18790,
        tokenConfigured: Boolean(ahTokenPath && fs.existsSync(ahTokenPath)),
      },
      desktop: {
        enabled: enabled && isEnabled(ll.desktop, false),
        configured: isEnabled(ll.desktop, false),
        configuredBackend: ll.desktop?.backend || "auto",
        backend: desktopProbe.backend,
        available: desktopProbe.available,
        degraded: desktopProbe.degraded,
        reason: desktopProbe.reason,
        waylandAvailable: Boolean(waylandSocket && fs.existsSync(waylandSocket)),
      },
      browser: {
        enabled: enabled && isEnabled(ll.browser, false),
        configured: isEnabled(ll.browser, false),
        stripQuery: ll.browser?.stripQuery !== false,
        excludeDomainsCount: Array.isArray(ll.browser?.excludeDomains) ? ll.browser.excludeDomains.length : 0,
        discoveredProfiles: browserProfiles.map((p) => ({
          kind: p.kind,
          browser: p.browser,
          profile: p.profile,
        })),
      },
    },
  };
}

export async function runLifelogSync(cfg, { source = null, full = false, startDate = null, endDate = null, fetchImpl = fetch } = {}) {
  const ll = cfg?.lifelog || {};
  const target = source ? String(source).trim().toLowerCase() : null;

  if (target && !["xiaomi", "browser"].includes(target)) {
    throw new Error(
      `Unsupported lifelog sync source "${source}". Supported pull sources: xiaomi, browser. ` +
        `(Use 'import-apple-health' / 'apple-health-server' for Apple Health, and 'desktop-watch' for desktop sessions.)`,
    );
  }

  const runXiaomi = target ? target === "xiaomi" : isEnabled(ll, false) && isEnabled(ll.xiaomi, false);
  const runBrowser = target ? target === "browser" : isEnabled(ll, false) && isEnabled(ll.browser, false);

  if (!runXiaomi && !runBrowser) {
    return {
      skipped: true,
      reason: target
        ? `source "${target}" not runnable`
        : "no pull lifelog sources enabled (set lifelog.enable and lifelog.xiaomi.enable / lifelog.browser.enable, or pass an explicit source)",
      results: {},
    };
  }

  return await withLock(cfg.lifelogLockPath, async () => {
    const results = {};
    if (runXiaomi) {
      try {
        results.xiaomi = await syncXiaomi(cfg, { startDate, endDate, full, fetchImpl });
      } catch (err) {
        results.xiaomi = { source: "xiaomi", error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (runBrowser) {
      try {
        results.browser = syncBrowserHistory(cfg, { full });
      } catch (err) {
        results.browser = { source: "browser", error: err instanceof Error ? err.message : String(err) };
      }
    }
    return { skipped: false, results };
  });
}
