/**
 * Human-readable TTY formatters for `agent-memory lifelog` subcommands.
 */

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

function fmtMinutes(min) {
  const m = Math.max(0, Math.round(Number(min) || 0));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return h > 0 ? `${h}h ${rem}m` : `${rem}m`;
}

export function formatLifelogStatusTty(data) {
  const lines = [
    "Lifelog Status",
    `  Enabled: ${data.enabled ? "yes" : "no"} (platform: ${data.platform || process.platform}, backup: ${data.backup ? "yes" : "no"})`,
    `  Database: ${data.dbPath} (${data.dbExists ? "present" : "not created yet"})`,
  ];
  if (data.dateRange?.earliest || data.dateRange?.latest) {
    lines.push(`  Date range: ${data.dateRange.earliest || "?"} .. ${data.dateRange.latest || "?"}`);
  }
  const c = data.counts || {};
  lines.push(
    `  Records: sleep=${c.sleep_sessions ?? 0}, health=${c.health_samples ?? 0}, daily=${c.daily_health_summaries ?? 0}, workouts=${c.workouts ?? 0}, desktop=${c.desktop_sessions ?? 0}, browser=${c.browser_visits ?? 0}`,
  );
  const s = data.sources || {};
  lines.push("  Sources:");
  lines.push(
    `    xiaomi:       ${s.xiaomi?.enabled ? "enabled" : "disabled"} (region=${s.xiaomi?.region || "cn"}, auth=${s.xiaomi?.authenticated ? "ok" : "missing"})`,
  );
  lines.push(
    `    appleHealth:  ${s.appleHealth?.enabled ? "enabled" : "disabled"} (ingest=${s.appleHealth?.ingestEnabled ? `${s.appleHealth.ingestHost}:${s.appleHealth.ingestPort}` : "off"})`,
  );
  const desktopBackend = s.desktop?.backend || "none";
  const desktopAvail = s.desktop?.available ? "ready" : "unavailable";
  const desktopNote = s.desktop?.reason ? ` — ${s.desktop.reason}` : "";
  lines.push(
    `    desktop:      ${s.desktop?.enabled ? "enabled" : "disabled"} (backend=${desktopBackend}, ${desktopAvail}${desktopNote})`,
  );
  lines.push(
    `    browser:      ${s.browser?.enabled ? "enabled" : "disabled"} (profiles=${s.browser?.discoveredProfiles?.length ?? 0}, stripQuery=${s.browser?.stripQuery ? "yes" : "no"})`,
  );
  return `${lines.join("\n")}\n`;
}

export function formatLifelogDayTty(data) {
  const lines = [`Lifelog Day Summary (${data.date})`];
  if (!data.exists) {
    lines.push("  (lifelog database not created yet)");
    return `${lines.join("\n")}\n`;
  }

  const sl = data.sleep || {};
  if ((sl.sessions?.length ?? 0) > 0) {
    const parts = [`asleep ${fmtMinutes(sl.totalAsleepMinutes)}`];
    if (sl.deepMinutes) parts.push(`deep ${fmtMinutes(sl.deepMinutes)}`);
    if (sl.lightMinutes) parts.push(`light ${fmtMinutes(sl.lightMinutes)}`);
    if (sl.remMinutes) parts.push(`rem ${fmtMinutes(sl.remMinutes)}`);
    if (sl.avgScore != null) parts.push(`score ${sl.avgScore}`);
    lines.push(`  Sleep: ${parts.join(", ")} (${sl.sessions.length} session${sl.sessions.length === 1 ? "" : "s"})`);
  } else {
    lines.push("  Sleep: none");
  }

  const h = data.health || {};
  const healthParts = [];
  if (h.steps != null) healthParts.push(`steps ${h.steps}`);
  if (h.caloriesKcal != null) healthParts.push(`cal ${h.caloriesKcal} kcal`);
  if (h.activeStandHours != null) healthParts.push(`stand ${h.activeStandHours}h`);
  if (h.restingHrBpm != null) healthParts.push(`resting HR ${h.restingHrBpm} bpm`);
  if (h.avgHrBpm != null) healthParts.push(`avg HR ${h.avgHrBpm} bpm`);
  if (h.avgSpo2Pct != null) healthParts.push(`SpO2 ${h.avgSpo2Pct}%`);
  if (h.avgStress != null) healthParts.push(`stress ${h.avgStress}`);
  if (h.avgHrvMs != null) healthParts.push(`HRV ${h.avgHrvMs} ms`);
  if (h.abnormalHrCount > 0) healthParts.push(`abnormal HR ${h.abnormalHrCount}`);
  lines.push(`  Health: ${healthParts.length > 0 ? healthParts.join(", ") : "none"}`);

  const w = data.workouts || {};
  if ((w.count ?? 0) > 0) {
    lines.push(
      `  Workouts: ${w.count} (${fmtDuration(w.totalDurationSeconds)}, ${w.totalCaloriesKcal} kcal)`,
    );
    for (const item of w.items || []) {
      lines.push(`    - ${item.sportType} (${item.source}): ${fmtDuration(item.durationSeconds)}`);
    }
  } else {
    lines.push("  Workouts: none");
  }

  const d = data.desktop || {};
  lines.push(
    `  Desktop: active ${fmtDuration(d.totalActiveSeconds)}, idle ${fmtDuration(d.totalIdleSeconds)}, locked ${fmtDuration(d.totalLockedSeconds)}`,
  );
  for (const app of d.topApps || []) {
    lines.push(`    - ${app.appId}: ${fmtDuration(app.durationSeconds)} (${app.sessions}x)`);
  }

  const b = data.browser || {};
  lines.push(`  Browser: ${b.totalVisits ?? 0} visits across ${b.uniqueDomains ?? 0} domains`);
  for (const dom of b.topDomains || []) {
    lines.push(`    - ${dom.domain}: ${dom.visits}`);
  }

  return `${lines.join("\n")}\n`;
}

export function formatLifelogEventsTty(data) {
  const events = Array.isArray(data?.events) ? data.events : [];
  if (events.length === 0) return "No lifelog events found.\n";
  const lines = [`Lifelog events (${events.length})`];
  for (const e of events) {
    if (e.kind === "sleep") {
      lines.push(`  [${e.timestamp}] sleep (${e.source}): ${fmtMinutes(e.asleepMinutes)}${e.score != null ? ` score=${e.score}` : ""}`);
    } else if (e.kind === "health") {
      lines.push(`  [${e.timestamp}] ${e.metric} (${e.source}): ${e.value} ${e.unit || ""}`.trimEnd());
    } else if (e.kind === "workout") {
      lines.push(`  [${e.timestamp}] workout (${e.source}): ${e.sportType} ${fmtDuration(e.durationSeconds)}`);
    } else if (e.kind === "desktop") {
      lines.push(`  [${e.timestamp}] desktop (${e.state}): ${e.appId} ${fmtDuration(e.durationSeconds)}${e.windowTitle ? ` — ${e.windowTitle}` : ""}`);
    } else if (e.kind === "browser") {
      lines.push(`  [${e.timestamp}] browser (${e.browser}): ${e.domain}${e.title ? ` — ${e.title}` : ""}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatLifelogSyncTty(data) {
  if (data?.skipped) {
    return `Lifelog sync skipped: ${data.reason}\n`;
  }
  const lines = ["Lifelog sync complete"];
  for (const [name, res] of Object.entries(data?.results || {})) {
    if (res?.error) {
      lines.push(`  - ${name}: error (${res.error})`);
    } else if (name === "xiaomi") {
      lines.push(
        `  - xiaomi (${res.range?.startDate}..${res.range?.endDate}): sleep=${res.sleepSessions}, health=${res.healthSamples}, daily=${res.dailySummaries}, workouts=${res.workouts}`,
      );
    } else if (name === "browser") {
      lines.push(
        `  - browser: ${res.inserted} visits inserted from ${res.profilesScanned} profile(s) (${res.skipped} skipped)`,
      );
    } else {
      lines.push(`  - ${name}: ok`);
    }
  }
  return `${lines.join("\n")}\n`;
}
