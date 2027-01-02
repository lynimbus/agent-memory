import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LIFELOG_LIVE_HINT =
    '实时个人状态仅供参考，仅在相关时自然融入，勿生硬播报或催睡';

export interface SqliteAdapter {
    all(sql: string, ...params: unknown[]): Record<string, unknown>[];
    get(sql: string, ...params: unknown[]): Record<string, unknown> | undefined;
    close(): void;
}

export interface SleepRow {
    id?: string | null;
    source?: string | null;
    start_at_ms?: number | null;
    end_at_ms?: number | null;
    duration_minutes?: number | null;
    asleep_minutes?: number | null;
    deep_minutes?: number | null;
    light_minutes?: number | null;
    rem_minutes?: number | null;
    score?: number | null;
    stages_json?: string | null;
}

export interface ThrottleState {
    summary: string;
    at: number;
}

export interface BuildLiveSummaryOptions {
    includeBrowserDomains?: boolean;
    nowMs?: number;
}

export async function openReadOnlyDb(dbPath: string): Promise<SqliteAdapter | null> {
    if (!dbPath || !existsSync(dbPath)) return null;

    // Try Bun's native SQLite first, then Node 22+/24+ built-in node:sqlite.
    // Use dynamic specifiers so bundlers do not try to inline runtime built-ins.
    try {
        const bunMod = 'bun:' + 'sqlite';
        const { Database } = await import(bunMod);
        const db = new Database(dbPath, { readonly: true });
        return {
            all: (sql, ...params) => db.query(sql).all(...params),
            get: (sql, ...params) => db.query(sql).get(...params),
            close: () => db.close(),
        };
    } catch {
        // fallback to node:sqlite
    }

    try {
        const nodeMod = 'node:' + 'sqlite';
        const { DatabaseSync } = await import(nodeMod);
        const db = new DatabaseSync(dbPath, { readOnly: true });
        return {
            all: (sql, ...params) => db.prepare(sql).all(...params),
            get: (sql, ...params) => db.prepare(sql).get(...params),
            close: () => db.close(),
        };
    } catch {
        return null;
    }
}

export function expandHome(p: string, homeDir: string = homedir()): string {
    if (p === '~') return homeDir;
    if (p.startsWith('~/')) return join(homeDir, p.slice(2));
    return p;
}

export function formatLocalDate(ms: number): string {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

export function formatLocalHHMM(ms: number): string {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatDurationMin(minutes: number): string {
    const m = Math.round(minutes);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem > 0 ? `${h}h${rem}m` : `${h}h`;
}

export function formatLifelogTag(summary: string): string {
    return `<lifelog-live hint="${LIFELOG_LIVE_HINT}">${summary}</lifelog-live>`;
}

const BROWSER_APPS = new Set([
    'chromium-browser',
    'browserclaw',
    'browseros',
    'google-chrome',
    'firefox',
    'zen',
    'brave-browser',
]);

const SELF_OR_CHROME_APPS = new Set([
    'alma',
    'alma-desktop',
    'noctalia',
    'umbriel',
    'xdg-desktop-portal',
]);

const IGNORED_DOMAINS = new Set([
    'localhost',
    '127.0.0.1',
    '::1',
    'accounts.google.com',
    'challenges.cloudflare.com',
    'newtab',
    'extensions',
    'settings',
]);

const IGNORED_DOMAIN_PREFIXES = [
    'auth.',
    'login.',
    'sso.',
    'oauth.',
    'signin.',
    'accounts.',
    'challenge.',
    'challenges.',
];

export function normalizeAppName(appId: string, windowTitle: string = ''): string {
    const id = (appId || '').toLowerCase();
    const title = (windowTitle || '').trim();
    const lowerTitle = title.toLowerCase();
    if (BROWSER_APPS.has(id) || id.includes('browser') || id.includes('chromium')) return 'BrowserOS';
    if (id.includes('ghostty')) return 'Ghostty';
    if (id === 'qq' || id === 'linuxqq') return 'QQ';
    if (id.includes('telegram')) return 'Telegram';
    if (id.includes('lutris')) return 'Lutris';
    if (
        id.includes('steam') ||
        id.includes('vodka') ||
        lowerTitle.includes('grand theft auto') ||
        (lowerTitle.includes('americas') && lowerTitle.includes('vodka'))
    ) {
        if (
            lowerTitle.includes('grand theft auto') ||
            lowerTitle.includes('gta') ||
            (lowerTitle.includes('americas') && lowerTitle.includes('vodka'))
        ) {
            return 'GTA6';
        }
        return title ? title.slice(0, 20).trim() : 'Game';
    }
    if (id.includes('prism') || id.includes('freesm') || id.includes('minecraft')) return 'Minecraft';
    if (id.includes('paseo')) return 'Paseo';
    if (id.includes('discord')) return 'Discord';
    if (id.includes('code') || id.includes('cursor')) return 'VSCode';
    if (!id && title) return title.slice(0, 18);
    return appId.split('.').pop() || appId;
}

export function cleanBrowserTitle(title: string): string {
    if (!title) return '';
    const cleaned = title
        .replace(/\s*[-–—|]\s*(BrowserOS(\s+neo)?|Chromium|Google Chrome|Mozilla Firefox)$/i, '')
        .replace(/^\(\d+\)\s*/, '')
        .trim();
    if (!cleaned || /^new tab$/i.test(cleaned) || cleaned === '新标签页') return '';
    return cleaned.length > 22 ? `${cleaned.slice(0, 21)}…` : cleaned;
}

export function normalizeDomain(domain: string): string {
    return String(domain || '')
        .trim()
        .toLowerCase()
        .replace(/^www\./, '');
}

export function isUsefulDomain(domain: string): boolean {
    if (!domain) return false;
    const d = normalizeDomain(domain);
    if (!d || !d.includes('.') || IGNORED_DOMAINS.has(d)) return false;
    if (/[/?#\s:]/.test(d)) return false;
    if (IGNORED_DOMAIN_PREFIXES.some((prefix) => d.startsWith(prefix))) return false;
    return true;
}

export function extractTopDomains(
    visits: Array<{ domain?: unknown }>,
    limit: number = 3
): string[] {
    const domains: string[] = [];
    for (const v of visits) {
        const d = normalizeDomain(String(v.domain || ''));
        if (isUsefulDomain(d) && !domains.includes(d)) {
            domains.push(d);
            if (domains.length >= limit) break;
        }
    }
    return domains;
}

function hasNonAwakeStagesJson(row: SleepRow): boolean {
    const rawStages = row?.stages_json;
    if (typeof rawStages !== 'string' || rawStages.trim().length === 0) return false;
    try {
        const parsed = JSON.parse(rawStages);
        if (!Array.isArray(parsed)) return false;
        return parsed.some((seg) => {
            const st = String(seg?.stage || '').trim().toLowerCase();
            return Boolean(st && st !== 'awake');
        });
    } catch {
        return false;
    }
}

export function hasSleepStages(row: SleepRow): boolean {
    if (!row || typeof row !== 'object') return false;
    if (
        (Number(row.deep_minutes) || 0) > 0 ||
        (Number(row.light_minutes) || 0) > 0 ||
        (Number(row.rem_minutes) || 0) > 0
    ) {
        return true;
    }
    return hasNonAwakeStagesJson(row);
}

function countPopulatedStageMetrics(row: SleepRow): number {
    let count = 0;
    if ((Number(row?.deep_minutes) || 0) > 0) count += 1;
    if ((Number(row?.light_minutes) || 0) > 0) count += 1;
    if ((Number(row?.rem_minutes) || 0) > 0) count += 1;
    return count;
}

function compareSleepQualityDesc(a: SleepRow, b: SleepRow): number {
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

    const aAsleep = Number(a?.asleep_minutes ?? a?.duration_minutes ?? 0);
    const bAsleep = Number(b?.asleep_minutes ?? b?.duration_minutes ?? 0);
    if (aAsleep !== bAsleep) return bAsleep - aAsleep;

    const aSpan = Math.max(0, (Number(a?.end_at_ms) || 0) - (Number(a?.start_at_ms) || 0));
    const bSpan = Math.max(0, (Number(b?.end_at_ms) || 0) - (Number(b?.start_at_ms) || 0));
    if (aSpan !== bSpan) return bSpan - aSpan;

    return String(a?.id || '').localeCompare(String(b?.id || ''));
}

export function areSleepSessionsOverlapping(
    a: SleepRow,
    b: SleepRow,
    minOverlapRatio: number = 0.5
): boolean {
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

export function dedupeSleepMinutes(
    rows: SleepRow[],
    minOverlapRatio: number = 0.5
): { totalAsleep: number; lastWakeMs: number; keptCount: number } {
    if (!Array.isArray(rows) || rows.length === 0) {
        return { totalAsleep: 0, lastWakeMs: 0, keptCount: 0 };
    }
    const sorted = [...rows].sort(compareSleepQualityDesc);
    const kept: Array<{ row: SleepRow; start: number; end: number; asleep: number }> = [];

    for (const r of sorted) {
        const start = Number(r.start_at_ms || 0);
        const end = Number(r.end_at_ms || 0);
        const asleep = Number(r.asleep_minutes || r.duration_minutes || 0);
        if (asleep <= 0 || end <= start) continue;

        const overlapsExisting = kept.some((k) =>
            areSleepSessionsOverlapping(r, k.row, minOverlapRatio)
        );
        if (!overlapsExisting) {
            kept.push({ row: r, start, end, asleep });
        }
    }

    const totalAsleep = kept.reduce((sum, x) => sum + x.asleep, 0);
    const lastWakeMs = kept.reduce((max, x) => Math.max(max, x.end), 0);
    return { totalAsleep, lastWakeMs, keptCount: kept.length };
}

export function shouldThrottleInjection(
    prev: ThrottleState | undefined,
    summary: string,
    nowMs: number,
    throttleMinutes: number
): boolean {
    if (!prev) return false;
    const throttleMs = Math.max(0, Number(throttleMinutes) || 0) * 60 * 1000;
    if (throttleMs <= 0) return false;
    return prev.summary === summary && nowMs - prev.at < throttleMs;
}

export async function buildLiveSummary(
    dbPath: string,
    options: boolean | BuildLiveSummaryOptions = true
): Promise<string | null> {
    const resolvedOptions: BuildLiveSummaryOptions =
        typeof options === 'boolean' ? { includeBrowserDomains: options } : options;
    const includeBrowserDomains = resolvedOptions.includeBrowserDomains ?? true;
    const now = resolvedOptions.nowMs ?? Date.now();

    const db = await openReadOnlyDb(expandHome(dbPath));
    if (!db) return null;

    try {
        const today = formatLocalDate(now);
        const parts: string[] = [];

        // 1. Latest non-Alma foreground app in last 20 minutes + top apps in last 30 minutes
        const cutoff20m = now - 20 * 60 * 1000;
        const cutoff30m = now - 30 * 60 * 1000;
        const recentDesktop = db.all(
            `SELECT app_id, window_title, state, start_at_ms, end_at_ms, duration_seconds
             FROM desktop_sessions
             WHERE end_at_ms >= ? AND state = 'active'
             ORDER BY end_at_ms DESC
             LIMIT 200`,
            cutoff30m
        );

        let latestActivity = '';
        let sawBrowserRecently = false;
        const appDurations = new Map<string, number>();

        for (const row of recentDesktop) {
            const rawId = String(row.app_id || '').toLowerCase();
            if (SELF_OR_CHROME_APPS.has(rawId)) continue;
            const name = normalizeAppName(String(row.app_id || ''), String(row.window_title || ''));
            if (name === 'BrowserOS') sawBrowserRecently = true;

            if (!latestActivity && Number(row.end_at_ms || 0) >= cutoff20m) {
                if (name === 'BrowserOS') {
                    const pageTitle = cleanBrowserTitle(String(row.window_title || ''));
                    latestActivity = pageTitle ? `BrowserOS(${pageTitle})` : 'BrowserOS';
                } else {
                    latestActivity = name;
                }
            }

            const clippedStart = Math.max(Number(row.start_at_ms || 0), cutoff30m);
            const clippedEnd = Math.min(Number(row.end_at_ms || now), now);
            const sec = Math.max(0, Math.round((clippedEnd - clippedStart) / 1000));
            if (sec > 0) {
                appDurations.set(name, (appDurations.get(name) || 0) + sec);
            }
        }

        if (latestActivity) {
            parts.push(`刚才:${latestActivity}`);
        }

        const topApps = [...appDurations.entries()]
            .filter(([, sec]) => sec >= 30)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([name, sec]) => `${name} ${Math.max(1, Math.round(sec / 60))}m`);

        if (topApps.length > 0) {
            parts.push(`近30m:${topApps.join(',')}`);
        }

        // 2. Top clean browser domains (only when browser was used in last 30m, looking back 90m for sync lag)
        if (includeBrowserDomains && sawBrowserRecently) {
            const cutoff90m = now - 90 * 60 * 1000;
            const visits = db.all(
                `SELECT domain, COUNT(*) AS cnt, MAX(visited_at_ms) AS last_ms
                 FROM browser_visits
                 WHERE visited_at_ms >= ?
                 GROUP BY domain
                 ORDER BY last_ms DESC
                 LIMIT 20`,
                cutoff90m
            );
            const domains = extractTopDomains(visits, 3);
            if (domains.length > 0) {
                parts.push(`常逛:${domains.join(',')}`);
            }
        }

        // 3. Today's deduplicated sleep
        const sleepRows = db.all(
            `SELECT id, source, start_at_ms, end_at_ms, duration_minutes, asleep_minutes, deep_minutes, light_minutes, rem_minutes, score, stages_json
             FROM sleep_sessions
             WHERE date = ?`,
            today
        ) as SleepRow[];
        const { totalAsleep, lastWakeMs } = dedupeSleepMinutes(sleepRows);
        if (totalAsleep > 0) {
            const wakeStr = lastWakeMs > 0 ? `(${formatLocalHHMM(lastWakeMs)}醒)` : '';
            parts.push(`今日睡眠:${formatDurationMin(totalAsleep)}${wakeStr}`);
        }

        // 4. Today's steps + latest heart rate (last 24h)
        const daily = db.get(
            `SELECT steps FROM daily_health_summaries WHERE date = ? ORDER BY updated_at DESC LIMIT 1`,
            today
        );
        if (daily && typeof daily.steps === 'number' && daily.steps > 0) {
            parts.push(`步数:${daily.steps}`);
        }

        const latestHr = db.get(
            `SELECT value, recorded_at_ms
             FROM health_samples
             WHERE metric = 'heart_rate' AND recorded_at_ms >= ?
             ORDER BY recorded_at_ms DESC
             LIMIT 1`,
            now - 24 * 60 * 60 * 1000
        );
        if (latestHr && typeof latestHr.value === 'number') {
            const hrTime = latestHr.recorded_at_ms ? `(${formatLocalHHMM(Number(latestHr.recorded_at_ms))})` : '';
            parts.push(`心率:${Math.round(latestHr.value)}${hrTime}`);
        }

        if (parts.length === 0) return null;
        return parts.join(' · ');
    } catch {
        return null;
    } finally {
        try {
            db.close();
        } catch {
            // ignore close error
        }
    }
}
