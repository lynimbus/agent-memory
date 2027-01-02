/**
 * Cross-platform desktop foreground app & idle/lock session tracker (ZERO keystroke/mouse capture).
 *
 * Supported backends (lifelog.desktop.backend):
 *   - "auto"          : Auto-detect platform & desktop environment
 *   - "wayland-wlr"   : Pure-Node Wayland zwlr_foreign_toplevel_manager_v1 + ext_idle_notifier_v1 + loginctl
 *                       (Sway, Hyprland, Niri, River, LabWC, umbriel, etc.), with CLI fallback (hyprctl/swaymsg/niri)
 *   - "kde-wayland"   : Pure-Node Wayland org_kde_plasma_window_management + ext_idle_notifier_v1 + loginctl/qdbus
 *   - "gnome-wayland" : GNOME Shell Window Calls D-Bus + org.gnome.Mutter.IdleMonitor + loginctl
 *                       (gracefully degrades to active/idle/locked tracking when Window Calls extension is absent)
 *   - "x11"           : Standard EWMH active window via xprop / xdotool + xprintidle / loginctl
 *   - "macos"         : JXA osascript frontmost app/window + ioreg HIDIdleTime & screen lock
 *   - "windows"       : Single persistent PowerShell Win32 P/Invoke child process (GetForegroundWindow + GetLastInputInfo)
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";

import { formatLocalDate, upsertDesktopSessions, withLifelogDb } from "./store.mjs";

export const DESKTOP_BACKENDS = Object.freeze([
  "auto",
  "wayland-wlr",
  "kde-wayland",
  "gnome-wayland",
  "x11",
  "macos",
  "windows",
]);

const WLR_TOPLEVEL_STATE_ACTIVATED = 2;
const KDE_WINDOW_STATE_ACTIVE = 1 << 0;

export function sanitizeWindowTitle(
  title,
  { recordWindowTitle = true, maxTitleChars = 120, redactTitlePatterns = [] } = {},
) {
  if (!recordWindowTitle || typeof title !== "string") return null;
  let cleaned = title.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  for (const pat of redactTitlePatterns || []) {
    if (!pat) continue;
    try {
      const re = pat instanceof RegExp ? pat : new RegExp(String(pat), "i");
      if (re.test(cleaned)) {
        return "[redacted]";
      }
    } catch {
      if (cleaned.toLowerCase().includes(String(pat).toLowerCase())) {
        return "[redacted]";
      }
    }
  }
  const limit = Math.max(8, Number(maxTitleChars) || 120);
  if (cleaned.length > limit) {
    cleaned = `${cleaned.slice(0, limit - 1)}…`;
  }
  return cleaned;
}

function makeDesktopSessionId(startMs, appId, state) {
  const digest = crypto
    .createHash("sha256")
    .update(`${startMs}\0${appId}\0${state}`)
    .digest("hex")
    .slice(0, 16);
  return `ds_${startMs}_${digest}`;
}

export function splitIntervalByLocalDate(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const slices = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const d = new Date(cursor);
    const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
    const sliceEnd = Math.min(endMs, nextMidnight);
    if (sliceEnd > cursor) {
      slices.push({
        date: formatLocalDate(cursor),
        startMs: cursor,
        endMs: sliceEnd,
        durationSeconds: Math.max(1, Math.round((sliceEnd - cursor) / 1000)),
      });
    }
    cursor = sliceEnd;
  }
  return slices;
}

export class DesktopSessionAggregator {
  constructor(opts = {}) {
    this.recordWindowTitle = opts.recordWindowTitle !== false;
    this.maxTitleChars = opts.maxTitleChars ?? 120;
    this.redactTitlePatterns = Array.isArray(opts.redactTitlePatterns) ? opts.redactTitlePatterns : [];
    this.excludeApps = new Set(
      (Array.isArray(opts.excludeApps) ? opts.excludeApps : [])
        .map((a) => String(a).trim().toLowerCase())
        .filter(Boolean),
    );
    this.current = null;
    this.pendingRows = [];
  }

  _buildRows(session, endMs) {
    const slices = splitIntervalByLocalDate(session.startMs, endMs);
    return slices.map((s) => ({
      id: makeDesktopSessionId(s.startMs, session.appId, session.state),
      source: "desktop",
      date: s.date,
      app_id: session.appId,
      window_title: session.windowTitle,
      state: session.state,
      start_at: new Date(s.startMs).toISOString(),
      start_at_ms: s.startMs,
      end_at: new Date(s.endMs).toISOString(),
      end_at_ms: s.endMs,
      duration_seconds: s.durationSeconds,
    }));
  }

  observe({ appId, windowTitle = null, state = "active", nowMs = Date.now() }) {
    const normalizedState = state === "locked" || state === "idle" ? state : "active";
    const normalizedApp =
      normalizedState === "active"
        ? String(appId || "unknown").trim() || "unknown"
        : `__${normalizedState}__`;

    if (normalizedState === "active" && this.excludeApps.has(normalizedApp.toLowerCase())) {
      this._closeCurrent(nowMs);
      return;
    }

    const sanitizedTitle =
      normalizedState === "active"
        ? sanitizeWindowTitle(windowTitle, {
            recordWindowTitle: this.recordWindowTitle,
            maxTitleChars: this.maxTitleChars,
            redactTitlePatterns: this.redactTitlePatterns,
          })
        : null;

    if (
      this.current &&
      this.current.appId === normalizedApp &&
      this.current.windowTitle === sanitizedTitle &&
      this.current.state === normalizedState
    ) {
      this.current.lastSeenMs = nowMs;
      return;
    }

    this._closeCurrent(nowMs);
    this.current = {
      appId: normalizedApp,
      windowTitle: sanitizedTitle,
      state: normalizedState,
      startMs: nowMs,
      lastSeenMs: nowMs,
    };
  }

  _closeCurrent(endMs) {
    if (!this.current) return;
    const effectiveEnd = Math.max(this.current.lastSeenMs, endMs);
    if (effectiveEnd - this.current.startMs >= 1000) {
      this.pendingRows.push(...this._buildRows(this.current, effectiveEnd));
    }
    this.current = null;
  }

  flush(nowMs = Date.now(), { close = false } = {}) {
    const rows = [...this.pendingRows];
    this.pendingRows.length = 0;

    if (this.current) {
      const effectiveEnd = Math.max(this.current.lastSeenMs, nowMs);
      if (effectiveEnd - this.current.startMs >= 1000) {
        rows.push(...this._buildRows(this.current, effectiveEnd));
      }
      if (close) {
        this.current = null;
      } else {
        this.current.lastSeenMs = effectiveEnd;
      }
    }
    return rows;
  }
}

// --- Pure parsers for cross-platform backends (unit-tested independently) ---

export function parseHyprctlActiveWindow(rawJson) {
  const obj = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  if (!obj || typeof obj !== "object") return null;
  const appId = String(obj.class || obj.initialClass || "").trim();
  if (!appId) return null;
  return { appId, windowTitle: typeof obj.title === "string" ? obj.title : null };
}

export function parseSwayTreeFocused(rawJson) {
  const root = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node.focused && (node.app_id || node.window_properties?.class || node.name)) {
      const appId = String(node.app_id || node.window_properties?.class || "").trim();
      if (appId) {
        return { appId, windowTitle: typeof node.name === "string" ? node.name : null };
      }
    }
    if (Array.isArray(node.nodes)) stack.push(...node.nodes);
    if (Array.isArray(node.floating_nodes)) stack.push(...node.floating_nodes);
  }
  return null;
}

export function parseNiriFocusedWindow(rawJson) {
  const obj = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  if (!obj || typeof obj !== "object") return null;
  const win = obj.Ok?.FocusedWindow ?? obj.FocusedWindow ?? obj;
  if (!win || typeof win !== "object") return null;
  const appId = String(win.app_id || "").trim();
  if (!appId) return null;
  return { appId, windowTitle: typeof win.title === "string" ? win.title : null };
}

export function parseGnomeWindowsListOutput(rawText) {
  const text = String(rawText || "").trim();
  // gdbus output looks like: ('[{"id":1,"wm_class":"org.gnome.Terminal","title":"bash","focus":true}]',)
  const firstBracket = text.indexOf("[");
  const lastBracket = text.lastIndexOf("]");
  if (firstBracket === -1 || lastBracket <= firstBracket) return null;
  const jsonStr = text.slice(firstBracket, lastBracket + 1).replace(/\\'/g, "'");
  const arr = JSON.parse(jsonStr);
  if (!Array.isArray(arr)) return null;
  const focused = arr.find((w) => w && w.focus === true);
  if (!focused) return null;
  const appId = String(focused.wm_class || focused.wm_class_instance || "").trim();
  if (!appId) return null;
  return { appId, windowTitle: typeof focused.title === "string" ? focused.title : null };
}

export function parseGnomeIdleTimeMs(rawText) {
  const m = String(rawText || "").match(/uint64\s+(\d+)|\((\d+),?\)/);
  const val = Number(m?.[1] ?? m?.[2]);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

export function parseXpropRootActiveWindow(rawText) {
  const m = String(rawText || "").match(/window id #\s*(0x[0-9a-fA-F]+)/);
  if (!m) return null;
  const id = m[1].toLowerCase();
  return id === "0x0" ? null : id;
}

export function parseXpropWindowInfo(rawText) {
  const text = String(rawText || "");
  let appId = null;
  const classMatch = text.match(/WM_CLASS\(STRING\)\s*=\s*"([^"]*)"(?:\s*,\s*"([^"]*)")?/);
  if (classMatch) {
    appId = (classMatch[2] || classMatch[1] || "").trim() || null;
  }
  let windowTitle = null;
  const utf8Match = text.match(/_NET_WM_NAME\(UTF8_STRING\)\s*=\s*"((?:[^"\\]|\\.)*)"/);
  const legacyMatch = text.match(/WM_NAME\(STRING\)\s*=\s*"((?:[^"\\]|\\.)*)"/);
  const rawTitle = utf8Match?.[1] ?? legacyMatch?.[1] ?? null;
  if (rawTitle !== null) {
    windowTitle = rawTitle.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (!appId && !windowTitle) return null;
  return { appId: appId || "unknown", windowTitle };
}

export function parseMacOsIdleTimeMs(ioregText) {
  const m = String(ioregText || "").match(/"HIDIdleTime"\s*=\s*(\d+)/);
  if (!m) return null;
  const ns = Number(m[1]);
  return Number.isFinite(ns) && ns >= 0 ? Math.floor(ns / 1_000_000) : null;
}

export function parseMacOsLocked(ioregText) {
  return /"CGSSessionScreenIsLocked"\s*=\s*Yes/i.test(String(ioregText || ""));
}

export function parseMacOsFrontmostOutput(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    const appId = String(obj.bundleId || obj.appName || "").trim();
    if (!appId) return null;
    return { appId, windowTitle: typeof obj.windowTitle === "string" && obj.windowTitle ? obj.windowTitle : null };
  } catch {
    return null;
  }
}

export function parseWindowsSnapshotLine(rawLine) {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== "object") return null;
    return {
      appId: typeof obj.appId === "string" && obj.appId.trim() ? obj.appId.trim() : null,
      windowTitle: typeof obj.windowTitle === "string" ? obj.windowTitle : null,
      idleMs: Number.isFinite(Number(obj.idleMs)) ? Number(obj.idleMs) : 0,
      locked: Boolean(obj.locked),
    };
  } catch {
    return null;
  }
}

// --- Environment & backend detection ---

export function resolveWaylandSocketPath(env = process.env) {
  const display = env?.WAYLAND_DISPLAY;
  if (!display) return null;
  if (path.isAbsolute(display)) return display;
  const runtimeDir = env?.XDG_RUNTIME_DIR;
  if (!runtimeDir) return null;
  return path.join(runtimeDir, display);
}

function defaultHasCommand(cmd) {
  try {
    const whichBin = process.platform === "win32" ? "where" : "which";
    execFileSync(whichBin, [cmd], { stdio: "ignore", timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

export function detectDesktopBackend({
  configuredBackend = "auto",
  platform = process.platform,
  env = process.env,
  hasCommand = defaultHasCommand,
  existsSync = fs.existsSync,
} = {}) {
  const requested = String(configuredBackend || "auto").trim().toLowerCase();
  if (!DESKTOP_BACKENDS.includes(requested)) {
    return {
      configured: requested,
      backend: "none",
      platform,
      available: false,
      degraded: false,
      reason: `Unsupported desktop backend "${configuredBackend}" (expected one of: ${DESKTOP_BACKENDS.join(", ")})`,
    };
  }

  const desktopEnv = `${env?.XDG_CURRENT_DESKTOP || ""} ${env?.XDG_SESSION_DESKTOP || ""}`.toLowerCase();
  const waylandSocket = resolveWaylandSocketPath(env);
  const hasWayland = Boolean(waylandSocket && existsSync(waylandSocket));
  const hasX11 = Boolean(env?.DISPLAY);

  let chosen = requested;
  if (requested === "auto") {
    if (platform === "darwin") {
      chosen = "macos";
    } else if (platform === "win32") {
      chosen = "windows";
    } else if (platform === "linux") {
      if (hasWayland) {
        if (desktopEnv.includes("kde") || desktopEnv.includes("plasma")) {
          chosen = "kde-wayland";
        } else if (desktopEnv.includes("gnome") || desktopEnv.includes("ubuntu") || desktopEnv.includes("pantheon")) {
          chosen = "gnome-wayland";
        } else {
          chosen = "wayland-wlr";
        }
      } else if (hasX11) {
        chosen = "x11";
      } else {
        return {
          configured: requested,
          backend: "none",
          platform,
          available: false,
          degraded: false,
          reason: "No graphical session detected (WAYLAND_DISPLAY and DISPLAY are unset)",
        };
      }
    } else {
      return {
        configured: requested,
        backend: "none",
        platform,
        available: false,
        degraded: false,
        reason: `Unsupported platform "${platform}" for desktop session tracking`,
      };
    }
  }

  if (chosen === "wayland-wlr") {
    const cliFallback = hasCommand("hyprctl")
      ? "hyprctl"
      : hasCommand("swaymsg")
        ? "swaymsg"
        : hasCommand("niri")
          ? "niri"
          : null;
    if (!hasWayland && !cliFallback) {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "Wayland display socket not found (WAYLAND_DISPLAY / XDG_RUNTIME_DIR unset)",
      };
    }
    return {
      configured: requested,
      backend: chosen,
      platform,
      available: true,
      degraded: false,
      reason: hasWayland
        ? "Wayland zwlr_foreign_toplevel_manager_v1 + ext_idle_notifier_v1"
        : `Wayland CLI fallback (${cliFallback})`,
    };
  }

  if (chosen === "kde-wayland") {
    if (!hasWayland) {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "KDE Wayland display socket not found",
      };
    }
    return {
      configured: requested,
      backend: chosen,
      platform,
      available: true,
      degraded: false,
      reason: "KDE Plasma Wayland (org_kde_plasma_window_management + ext_idle_notifier_v1)",
    };
  }

  if (chosen === "gnome-wayland") {
    const hasGdbus = hasCommand("gdbus");
    if (!hasGdbus) {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "gdbus not found on PATH; install glib2/gio for GNOME Wayland tracking",
      };
    }
    return {
      configured: requested,
      backend: chosen,
      platform,
      available: true,
      degraded: false,
      reason: "GNOME Wayland D-Bus (install Window Calls extension for per-app titles; degrades gracefully to idle/lock tracking)",
    };
  }

  if (chosen === "x11") {
    const hasXprop = hasCommand("xprop");
    const hasXdotool = hasCommand("xdotool");
    if (!hasX11) {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "DISPLAY environment variable is unset",
      };
    }
    if (!hasXprop && !hasXdotool) {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "Neither xprop nor xdotool found on PATH; install xorg-xprop (and optionally xprintidle) for X11 tracking",
      };
    }
    return {
      configured: requested,
      backend: chosen,
      platform,
      available: true,
      degraded: false,
      reason: `X11 EWMH (${hasXprop ? "xprop" : "xdotool"}${hasCommand("xprintidle") ? " + xprintidle" : ""})`,
    };
  }

  if (chosen === "macos") {
    if (platform !== "darwin") {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "macos backend requires darwin platform",
      };
    }
    return {
      configured: requested,
      backend: chosen,
      platform,
      available: true,
      degraded: false,
      reason: "macOS osascript (JXA) + ioreg HIDIdleTime (grant Accessibility permission for window titles)",
    };
  }

  if (chosen === "windows") {
    if (platform !== "win32") {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "windows backend requires win32 platform",
      };
    }
    const ps = hasCommand("pwsh") ? "pwsh" : hasCommand("powershell.exe") ? "powershell.exe" : null;
    if (!ps) {
      return {
        configured: requested,
        backend: chosen,
        platform,
        available: false,
        degraded: false,
        reason: "PowerShell (pwsh / powershell.exe) not found on PATH",
      };
    }
    return {
      configured: requested,
      backend: chosen,
      platform,
      available: true,
      degraded: false,
      reason: `Windows persistent ${ps} Win32 P/Invoke (GetForegroundWindow + GetLastInputInfo)`,
    };
  }

  return { configured: requested, backend: "none", platform, available: false, degraded: false, reason: "Unknown backend" };
}

// --- Async subprocess helper ---

function runCmd(cmd, args, timeout = 2500) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: "utf8" }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      resolve(String(stdout || ""));
    });
  });
}

async function checkLogindLocked() {
  const sid = process.env.XDG_SESSION_ID || "auto";
  const out = await runCmd("loginctl", ["show-session", sid, "-p", "LockedHint", "--value"], 2000);
  return String(out || "").trim().toLowerCase() === "yes";
}

// --- Pure-Node Wayland wire protocol helpers ---

function wlPad4(n) {
  return (n + 3) & ~3;
}

function wlEncodeString(str) {
  const utf8 = Buffer.from(str, "utf8");
  const lenWithNull = utf8.length + 1;
  const padded = wlPad4(lenWithNull);
  const buf = Buffer.alloc(4 + padded);
  buf.writeUInt32LE(lenWithNull, 0);
  utf8.copy(buf, 4);
  return buf;
}

function wlBuildMessage(objId, opcode, payloadBufs = []) {
  const payload = payloadBufs.length > 0 ? Buffer.concat(payloadBufs) : Buffer.alloc(0);
  const totalSize = 8 + payload.length;
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(objId, 0);
  header.writeUInt32LE(((totalSize & 0xffff) << 16) | (opcode & 0xffff), 4);
  return payload.length > 0 ? Buffer.concat([header, payload]) : header;
}

function wlReadString(buf, offset) {
  if (offset + 4 > buf.length) return { value: "", next: buf.length };
  const len = buf.readUInt32LE(offset);
  const start = offset + 4;
  const end = Math.min(buf.length, start + Math.max(0, len - 1));
  const value = buf.toString("utf8", start, end);
  return { value, next: offset + 4 + wlPad4(len) };
}

function wlReadArrayU32(buf, offset) {
  if (offset + 4 > buf.length) return { values: [], next: buf.length };
  const byteLen = buf.readUInt32LE(offset);
  const values = [];
  const start = offset + 4;
  for (let p = 0; p + 4 <= byteLen && start + p + 4 <= buf.length; p += 4) {
    values.push(buf.readUInt32LE(start + p));
  }
  return { values, next: start + wlPad4(byteLen) };
}

// --- Backend runners ---

function createPersister(cfg, aggregator, { flushIntervalMs, onFlush, onError }) {
  const persistFlush = (close = false) => {
    const rows = aggregator.flush(Date.now(), { close });
    if (rows.length > 0) {
      try {
        withLifelogDb(cfg.lifelogDbPath, (db) => upsertDesktopSessions(db, rows));
        if (typeof onFlush === "function") onFlush(rows);
      } catch (err) {
        if (typeof onError === "function") onError(err);
      }
    }
  };
  const flushTimer = setInterval(() => persistFlush(false), flushIntervalMs);
  flushTimer.unref?.();
  return {
    stopFlush: () => {
      clearInterval(flushTimer);
      persistFlush(true);
    },
  };
}

function startWaylandWatcher(cfg, aggregator, { mode, idleTimeoutMs, pollIntervalMs, flushIntervalMs, onFlush, onError }) {
  const socketPath = resolveWaylandSocketPath();
  const { stopFlush } = createPersister(cfg, aggregator, { flushIntervalMs, onFlush, onError });
  let stopped = false;
  let fallbackTimer = null;

  const startCliFallback = () => {
    if (fallbackTimer || stopped) return;
    const poll = async () => {
      if (stopped) return;
      if (await checkLogindLocked()) {
        aggregator.observe({ state: "locked" });
        return;
      }
      let win = null;
      const hypr = await runCmd("hyprctl", ["activewindow", "-j"]);
      if (hypr) {
        try { win = parseHyprctlActiveWindow(hypr); } catch {}
      }
      if (!win) {
        const sway = await runCmd("swaymsg", ["-t", "get_tree"]);
        if (sway) {
          try { win = parseSwayTreeFocused(sway); } catch {}
        }
      }
      if (!win) {
        const niri = await runCmd("niri", ["msg", "-j", "focused-window"]);
        if (niri) {
          try { win = parseNiriFocusedWindow(niri); } catch {}
        }
      }
      if (win) {
        aggregator.observe({ appId: win.appId, windowTitle: win.windowTitle, state: "active" });
      }
    };
    void poll();
    fallbackTimer = setInterval(() => { void poll(); }, pollIntervalMs);
    fallbackTimer.unref?.();
  };

  if (!socketPath || !fs.existsSync(socketPath)) {
    startCliFallback();
    return {
      backend: mode,
      aggregator,
      stop: () => {
        if (stopped) return;
        stopped = true;
        if (fallbackTimer) clearInterval(fallbackTimer);
        stopFlush();
      },
    };
  }

  const toplevels = new Map();
  let nextObjId = 2;
  const registryId = nextObjId++;
  let wlrManagerId = null;
  let kdeManagerId = null;
  let idleNotifierId = null;
  let idleNotificationId = null;
  let seatId = null;
  let isIdle = false;
  let isLocked = false;
  let activeHandleId = null;

  const emitCurrentState = () => {
    if (isLocked) {
      aggregator.observe({ state: "locked" });
      return;
    }
    if (isIdle) {
      aggregator.observe({ state: "idle" });
      return;
    }
    const active = activeHandleId ? toplevels.get(activeHandleId) : null;
    if (active && active.appId) {
      aggregator.observe({ appId: active.appId, windowTitle: active.title, state: "active" });
    } else if (mode === "kde-wayland" && !kdeManagerId) {
      aggregator.observe({ appId: "__desktop__", state: "active" });
    }
  };

  const sock = net.createConnection(socketPath);
  let rxBuf = Buffer.alloc(0);

  const send = (buf) => {
    if (!stopped && !sock.destroyed) sock.write(buf);
  };

  const bindGlobal = (name, iface, version) => {
    const id = nextObjId++;
    const nameBuf = Buffer.allocUnsafe(4);
    nameBuf.writeUInt32LE(name, 0);
    const verBuf = Buffer.allocUnsafe(4);
    verBuf.writeUInt32LE(version, 0);
    const idBuf = Buffer.allocUnsafe(4);
    idBuf.writeUInt32LE(id, 0);
    send(wlBuildMessage(registryId, 0, [nameBuf, wlEncodeString(iface), verBuf, idBuf]));
    return id;
  };

  const maybeCreateIdleNotification = () => {
    if (!idleNotifierId || !seatId || idleNotificationId) return;
    idleNotificationId = nextObjId++;
    const idBuf = Buffer.allocUnsafe(4);
    idBuf.writeUInt32LE(idleNotificationId, 0);
    const timeoutBuf = Buffer.allocUnsafe(4);
    timeoutBuf.writeUInt32LE(idleTimeoutMs >>> 0, 0);
    const seatBuf = Buffer.allocUnsafe(4);
    seatBuf.writeUInt32LE(seatId, 0);
    send(wlBuildMessage(idleNotifierId, 1, [idBuf, timeoutBuf, seatBuf]));
  };

  sock.on("connect", () => {
    const idBuf = Buffer.allocUnsafe(4);
    idBuf.writeUInt32LE(registryId, 0);
    send(wlBuildMessage(1, 1, [idBuf]));
  });

  sock.on("data", (chunk) => {
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : chunk;
    while (rxBuf.length >= 8) {
      const objId = rxBuf.readUInt32LE(0);
      const sizeAndOp = rxBuf.readUInt32LE(4);
      const msgSize = (sizeAndOp >>> 16) & 0xffff;
      const opcode = sizeAndOp & 0xffff;
      if (msgSize < 8 || rxBuf.length < msgSize) break;
      const payload = rxBuf.subarray(8, msgSize);
      rxBuf = rxBuf.subarray(msgSize);

      if (objId === registryId && opcode === 0) {
        const name = payload.readUInt32LE(0);
        const { value: iface, next } = wlReadString(payload, 4);
        const version = next + 4 <= payload.length ? payload.readUInt32LE(next) : 1;
        if (iface === "zwlr_foreign_toplevel_manager_v1" && !wlrManagerId) {
          wlrManagerId = bindGlobal(name, iface, Math.min(version, 3));
        } else if (iface === "org_kde_plasma_window_management" && !kdeManagerId) {
          kdeManagerId = bindGlobal(name, iface, Math.min(version, 16));
        } else if (iface === "ext_idle_notifier_v1" && !idleNotifierId) {
          idleNotifierId = bindGlobal(name, iface, Math.min(version, 2));
          maybeCreateIdleNotification();
        } else if (iface === "wl_seat" && !seatId) {
          seatId = bindGlobal(name, iface, Math.min(version, 5));
          maybeCreateIdleNotification();
        }
      } else if (objId === wlrManagerId && opcode === 0) {
        const handleId = payload.readUInt32LE(0);
        toplevels.set(handleId, { kind: "wlr", appId: "", title: "", activated: false });
      } else if (objId === kdeManagerId && (opcode === 1 || opcode === 4)) {
        // org_kde_plasma_window_management::window (opcode 1, u32 id) or window_with_uuid (opcode 4, u32 id, string uuid)
        const internalId = payload.readUInt32LE(0);
        const winObjId = nextObjId++;
        toplevels.set(winObjId, { kind: "kde", appId: "", title: "", activated: false });
        const winIdBuf = Buffer.allocUnsafe(4);
        winIdBuf.writeUInt32LE(winObjId, 0);
        if (opcode === 4) {
          const { value: uuid } = wlReadString(payload, 4);
          // get_window_by_uuid (opcode 2)
          send(wlBuildMessage(kdeManagerId, 2, [winIdBuf, wlEncodeString(uuid)]));
        } else {
          const internalBuf = Buffer.allocUnsafe(4);
          internalBuf.writeUInt32LE(internalId, 0);
          // get_window (opcode 1)
          send(wlBuildMessage(kdeManagerId, 1, [winIdBuf, internalBuf]));
        }
      } else if (toplevels.has(objId)) {
        const entry = toplevels.get(objId);
        if (entry.kind === "wlr") {
          if (opcode === 0) entry.title = wlReadString(payload, 0).value;
          else if (opcode === 1) entry.appId = wlReadString(payload, 0).value;
          else if (opcode === 4) entry.activated = wlReadArrayU32(payload, 0).values.includes(WLR_TOPLEVEL_STATE_ACTIVATED);
          else if (opcode === 5) {
            if (entry.activated) {
              activeHandleId = objId;
              emitCurrentState();
            } else if (activeHandleId === objId) {
              activeHandleId = [...toplevels.entries()].find(([, t]) => t.activated)?.[0] ?? null;
              emitCurrentState();
            }
          } else if (opcode === 6) {
            toplevels.delete(objId);
            if (activeHandleId === objId) activeHandleId = null;
          }
        } else if (entry.kind === "kde") {
          // org_kde_plasma_window: 0=title_changed, 1=app_id_changed, 2=state_changed, 11=unmapped
          if (opcode === 0) {
            entry.title = wlReadString(payload, 0).value;
            if (entry.activated) emitCurrentState();
          } else if (opcode === 1) {
            entry.appId = wlReadString(payload, 0).value;
            if (entry.activated) emitCurrentState();
          } else if (opcode === 2 && payload.length >= 4) {
            const flags = payload.readUInt32LE(0);
            entry.activated = Boolean(flags & KDE_WINDOW_STATE_ACTIVE);
            if (entry.activated) {
              activeHandleId = objId;
              emitCurrentState();
            } else if (activeHandleId === objId) {
              activeHandleId = [...toplevels.entries()].find(([, t]) => t.activated)?.[0] ?? null;
              emitCurrentState();
            }
          } else if (opcode === 11) {
            toplevels.delete(objId);
            if (activeHandleId === objId) activeHandleId = null;
          }
        }
      } else if (objId === idleNotificationId) {
        if (opcode === 0) {
          isIdle = true;
          emitCurrentState();
        } else if (opcode === 1) {
          isIdle = false;
          emitCurrentState();
        }
      }
    }
  });

  sock.on("error", (err) => {
    if (!stopped && typeof onError === "function") onError(err);
  });

  // If neither wlr nor kde window management protocol was advertised within 2s, fall back to compositor CLI IPC
  const probeTimer = setTimeout(() => {
    if (!stopped && !wlrManagerId && !kdeManagerId) {
      startCliFallback();
    }
  }, 2000);
  probeTimer.unref?.();

  const lockPollTimer = setInterval(async () => {
    const locked = await checkLogindLocked();
    if (locked !== isLocked) {
      isLocked = locked;
      emitCurrentState();
    }
  }, 15_000);
  lockPollTimer.unref?.();

  return {
    backend: mode,
    aggregator,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(probeTimer);
      clearInterval(lockPollTimer);
      if (fallbackTimer) clearInterval(fallbackTimer);
      stopFlush();
      try { sock.end(); } catch {}
      try { sock.destroy(); } catch {}
    },
  };
}

function startPollingWatcher(cfg, aggregator, { backend, pollFn, pollIntervalMs, flushIntervalMs, onFlush, onError }) {
  const { stopFlush } = createPersister(cfg, aggregator, { flushIntervalMs, onFlush, onError });
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    try {
      await pollFn();
    } catch (err) {
      if (!stopped && typeof onError === "function") onError(err);
    }
  };

  void tick();
  const timer = setInterval(() => { void tick(); }, pollIntervalMs);
  timer.unref?.();

  return {
    backend,
    aggregator,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      stopFlush();
    },
  };
}

function startWindowsWatcher(cfg, aggregator, { idleTimeoutMs, pollIntervalMs, flushIntervalMs, onFlush, onError }) {
  const { stopFlush } = createPersister(cfg, aggregator, { flushIntervalMs, onFlush, onError });
  const psCmd = defaultHasCommand("pwsh") ? "pwsh" : "powershell.exe";
  const pollSec = Math.max(1, Math.round(pollIntervalMs / 1000));
  const script = `
Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class WinLifelog {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
  public static long GetIdleMs() {
    LASTINPUTINFO lii = new LASTINPUTINFO();
    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref lii)) return 0;
    return (long)(unchecked((uint)Environment.TickCount) - lii.dwTime);
  }
  public static bool IsLocked() {
    IntPtr h = OpenInputDesktop(0, false, 0x0100);
    if (h == IntPtr.Zero) return true;
    CloseDesktop(h);
    return false;
  }
}
"@
while ($true) {
  $locked = [WinLifelog]::IsLocked()
  $idleMs = [WinLifelog]::GetIdleMs()
  $appId = $null
  $title = $null
  if (-not $locked) {
    $hwnd = [WinLifelog]::GetForegroundWindow()
    if ($hwnd -ne [IntPtr]::Zero) {
      $sb = New-Object System.Text.StringBuilder 512
      [void][WinLifelog]::GetWindowText($hwnd, $sb, 512)
      $title = $sb.ToString()
      $pidOut = 0
      [void][WinLifelog]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
      try { $appId = (Get-Process -Id $pidOut -ErrorAction Stop).ProcessName } catch {}
    }
  }
  [Console]::Out.WriteLine((@{ appId = $appId; windowTitle = $title; idleMs = $idleMs; locked = $locked } | ConvertTo-Json -Compress))
  Start-Sleep -Seconds ${pollSec}
}
`;
  const child = spawn(psCmd, ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stopped = false;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const snap = parseWindowsSnapshotLine(line);
    if (!snap) return;
    if (snap.locked) {
      aggregator.observe({ state: "locked" });
    } else if (snap.idleMs >= idleTimeoutMs) {
      aggregator.observe({ state: "idle" });
    } else if (snap.appId) {
      aggregator.observe({ appId: snap.appId, windowTitle: snap.windowTitle, state: "active" });
    }
  });
  child.on("error", (err) => {
    if (!stopped && typeof onError === "function") onError(err);
  });

  return {
    backend: "windows",
    aggregator,
    stop: () => {
      if (stopped) return;
      stopped = true;
      rl.close();
      try { child.kill(); } catch {}
      stopFlush();
    },
  };
}

export function startDesktopWatcher(cfg, { onFlush = null, onError = null } = {}) {
  const dCfg = cfg?.lifelog?.desktop || {};
  const detected = detectDesktopBackend({ configuredBackend: dCfg.backend || "auto" });
  if (!detected.available) {
    throw new Error(`Desktop tracker unavailable (${detected.backend}): ${detected.reason}`);
  }

  const idleTimeoutMs = Math.max(10, Number(dCfg.idleTimeoutSeconds) || 300) * 1000;
  const flushIntervalMs = Math.max(5, Number(dCfg.flushIntervalSeconds) || 30) * 1000;
  const pollIntervalMs = Math.max(2, Number(dCfg.pollIntervalSeconds) || 5) * 1000;
  const aggregator = new DesktopSessionAggregator(dCfg);

  if (detected.backend === "wayland-wlr" || detected.backend === "kde-wayland") {
    return startWaylandWatcher(cfg, aggregator, {
      mode: detected.backend,
      idleTimeoutMs,
      pollIntervalMs,
      flushIntervalMs,
      onFlush,
      onError,
    });
  }

  if (detected.backend === "gnome-wayland") {
    let windowCallsUnavailable = false;
    return startPollingWatcher(cfg, aggregator, {
      backend: "gnome-wayland",
      pollIntervalMs,
      flushIntervalMs,
      onFlush,
      onError,
      pollFn: async () => {
        if (await checkLogindLocked()) {
          aggregator.observe({ state: "locked" });
          return;
        }
        const idleOut = await runCmd("gdbus", [
          "call", "--session", "--dest", "org.gnome.Mutter.IdleMonitor",
          "--object-path", "/org/gnome/Mutter/IdleMonitor/Core",
          "--method", "org.gnome.Mutter.IdleMonitor.GetIdletime",
        ]);
        const idleMs = parseGnomeIdleTimeMs(idleOut);
        if (idleMs !== null && idleMs >= idleTimeoutMs) {
          aggregator.observe({ state: "idle" });
          return;
        }
        if (!windowCallsUnavailable) {
          const winOut = await runCmd("gdbus", [
            "call", "--session", "--dest", "org.gnome.Shell",
            "--object-path", "/org/gnome/Shell/Extensions/Windows",
            "--method", "org.gnome.Shell.Extensions.Windows.List",
          ]);
          if (winOut) {
            try {
              const win = parseGnomeWindowsListOutput(winOut);
              if (win) {
                aggregator.observe({ appId: win.appId, windowTitle: win.windowTitle, state: "active" });
                return;
              }
            } catch {}
          } else {
            windowCallsUnavailable = true;
          }
        }
        // Graceful degradation: record active session without error spam when Window Calls extension is absent
        aggregator.observe({ appId: "__desktop__", state: "active" });
      },
    });
  }

  if (detected.backend === "x11") {
    return startPollingWatcher(cfg, aggregator, {
      backend: "x11",
      pollIntervalMs,
      flushIntervalMs,
      onFlush,
      onError,
      pollFn: async () => {
        if (await checkLogindLocked()) {
          aggregator.observe({ state: "locked" });
          return;
        }
        const idleOut = await runCmd("xprintidle", []);
        const idleMs = idleOut !== null ? Number(idleOut.trim()) : null;
        if (Number.isFinite(idleMs) && idleMs >= idleTimeoutMs) {
          aggregator.observe({ state: "idle" });
          return;
        }
        const rootOut = await runCmd("xprop", ["-root", "_NET_ACTIVE_WINDOW"]);
        const winId = parseXpropRootActiveWindow(rootOut);
        if (winId) {
          const infoOut = await runCmd("xprop", ["-id", winId, "WM_CLASS", "_NET_WM_NAME", "WM_NAME"]);
          const info = parseXpropWindowInfo(infoOut);
          if (info) {
            aggregator.observe({ appId: info.appId, windowTitle: info.windowTitle, state: "active" });
            return;
          }
        }
        const xdoId = await runCmd("xdotool", ["getactivewindow"]);
        if (xdoId && xdoId.trim()) {
          const [cls, name] = await Promise.all([
            runCmd("xdotool", ["getwindowclassname", xdoId.trim()]),
            runCmd("xdotool", ["getwindowname", xdoId.trim()]),
          ]);
          if (cls && cls.trim()) {
            aggregator.observe({ appId: cls.trim(), windowTitle: name?.trim() || null, state: "active" });
          }
        }
      },
    });
  }

  if (detected.backend === "macos") {
    const jxaScript = `
      const se = Application("System Events");
      const front = se.applicationProcesses.whose({ frontmost: true })[0];
      const appName = front ? front.name() : "";
      let bundleId = "";
      try { bundleId = front.bundleIdentifier() || ""; } catch (e) {}
      let title = "";
      try { title = front.windows[0].name() || ""; } catch (e) {}
      JSON.stringify({ appName, bundleId, windowTitle: title });
    `;
    return startPollingWatcher(cfg, aggregator, {
      backend: "macos",
      pollIntervalMs,
      flushIntervalMs,
      onFlush,
      onError,
      pollFn: async () => {
        const [rootIoreg, hidIoreg] = await Promise.all([
          runCmd("ioreg", ["-n", "Root", "-d1"]),
          runCmd("ioreg", ["-c", "IOHIDSystem"]),
        ]);
        if (parseMacOsLocked(rootIoreg)) {
          aggregator.observe({ state: "locked" });
          return;
        }
        const idleMs = parseMacOsIdleTimeMs(hidIoreg);
        if (idleMs !== null && idleMs >= idleTimeoutMs) {
          aggregator.observe({ state: "idle" });
          return;
        }
        const frontOut = await runCmd("osascript", ["-l", "JavaScript", "-e", jxaScript]);
        const info = parseMacOsFrontmostOutput(frontOut);
        if (info) {
          aggregator.observe({ appId: info.appId, windowTitle: info.windowTitle, state: "active" });
        }
      },
    });
  }

  if (detected.backend === "windows") {
    return startWindowsWatcher(cfg, aggregator, {
      idleTimeoutMs,
      pollIntervalMs,
      flushIntervalMs,
      onFlush,
      onError,
    });
  }

  throw new Error(`Unsupported desktop backend: ${detected.backend}`);
}
