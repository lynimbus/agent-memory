/**
 * Linux Wayland desktop foreground app & idle/lock session tracker (ZERO keystroke/mouse capture).
 *
 * Uses a pure Node.js Wayland wire protocol client over UNIX socket ($XDG_RUNTIME_DIR/$WAYLAND_DISPLAY)
 * binding:
 *   - zwlr_foreign_toplevel_manager_v1 (active app_id & window title on umbriel / wlroots compositors)
 *   - ext_idle_notifier_v1 + wl_seat (idle / resumed notifications without any input logging)
 * Plus optional loginctl LockedHint check for screen-lock state.
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";

import { formatLocalDate, upsertDesktopSessions, withLifelogDb } from "./store.mjs";

const WLR_TOPLEVEL_STATE_ACTIVATED = 2;

export function sanitizeWindowTitle(title, { recordWindowTitle = true, maxTitleChars = 120, redactTitlePatterns = [] } = {}) {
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

/**
 * Splits a [startMs, endMs] interval across local midnight boundaries so every row
 * belongs cleanly to a single YYYY-MM-DD calendar date.
 */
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

/**
 * Stateful aggregator that merges contiguous (appId, windowTitle, state) intervals
 * and emits database rows on transitions, periodic flushes, and shutdown.
 */
export class DesktopSessionAggregator {
  constructor(opts = {}) {
    this.recordWindowTitle = opts.recordWindowTitle !== false;
    this.maxTitleChars = opts.maxTitleChars ?? 120;
    this.redactTitlePatterns = Array.isArray(opts.redactTitlePatterns) ? opts.redactTitlePatterns : [];
    this.excludeApps = new Set(
      (Array.isArray(opts.excludeApps) ? opts.excludeApps : []).map((a) => String(a).trim().toLowerCase()).filter(Boolean),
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

// --- Minimal pure-Node Wayland wire protocol helpers ---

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

function checkLogindLocked() {
  return new Promise((resolve) => {
    const sid = process.env.XDG_SESSION_ID || "auto";
    execFile("loginctl", ["show-session", sid, "-p", "LockedHint", "--value"], { timeout: 2000 }, (err, stdout) => {
      if (err) {
        resolve(false);
        return;
      }
      resolve(String(stdout || "").trim().toLowerCase() === "yes");
    });
  });
}

export function resolveWaylandSocketPath(env = process.env) {
  const display = env.WAYLAND_DISPLAY;
  if (!display) return null;
  if (path.isAbsolute(display)) return display;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir) return null;
  return path.join(runtimeDir, display);
}

/**
 * Starts the Wayland desktop session watcher (event-driven over Wayland UNIX socket).
 * Returns a handle with `stop()` for clean shutdown.
 */
export function startDesktopWatcher(cfg, { onFlush = null, onError = null } = {}) {
  const socketPath = resolveWaylandSocketPath();
  if (!socketPath) {
    throw new Error("Wayland display not available (WAYLAND_DISPLAY / XDG_RUNTIME_DIR unset)");
  }

  const dCfg = cfg?.lifelog?.desktop || {};
  const idleTimeoutMs = Math.max(10, Number(dCfg.idleTimeoutSeconds) || 300) * 1000;
  const flushIntervalMs = Math.max(5, Number(dCfg.flushIntervalSeconds) || 30) * 1000;

  const aggregator = new DesktopSessionAggregator(dCfg);
  const toplevels = new Map(); // handleId -> { appId, title, activated }

  let nextObjId = 2; // 1 is wl_display
  const registryId = nextObjId++;
  let managerId = null;
  let idleNotifierId = null;
  let idleNotificationId = null;
  let seatId = null;
  let isIdle = false;
  let isLocked = false;
  let activeHandleId = null;
  let stopped = false;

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
    }
  };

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

  const sock = net.createConnection(socketPath);
  let rxBuf = Buffer.alloc(0);

  const send = (buf) => {
    if (!stopped && !sock.destroyed) {
      sock.write(buf);
    }
  };

  const bindGlobal = (name, iface, version) => {
    const id = nextObjId++;
    const nameBuf = Buffer.allocUnsafe(4);
    nameBuf.writeUInt32LE(name, 0);
    const verBuf = Buffer.allocUnsafe(4);
    verBuf.writeUInt32LE(version, 0);
    const idBuf = Buffer.allocUnsafe(4);
    idBuf.writeUInt32LE(id, 0);
    send(wlBuildMessage(registryId, 0 /* bind */, [nameBuf, wlEncodeString(iface), verBuf, idBuf]));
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
    // ext_idle_notifier_v1::get_idle_notification (opcode 1)
    send(wlBuildMessage(idleNotifierId, 1, [idBuf, timeoutBuf, seatBuf]));
  };

  sock.on("connect", () => {
    // wl_display::get_registry (opcode 1, new_id = registryId)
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

      if (objId === registryId && opcode === 0 /* global */) {
        const name = payload.readUInt32LE(0);
        const { value: iface, next } = wlReadString(payload, 4);
        const version = next + 4 <= payload.length ? payload.readUInt32LE(next) : 1;
        if (iface === "zwlr_foreign_toplevel_manager_v1" && !managerId) {
          managerId = bindGlobal(name, iface, Math.min(version, 3));
        } else if (iface === "ext_idle_notifier_v1" && !idleNotifierId) {
          idleNotifierId = bindGlobal(name, iface, Math.min(version, 2));
          maybeCreateIdleNotification();
        } else if (iface === "wl_seat" && !seatId) {
          seatId = bindGlobal(name, iface, Math.min(version, 5));
          maybeCreateIdleNotification();
        }
      } else if (objId === managerId && opcode === 0 /* toplevel */) {
        const handleId = payload.readUInt32LE(0);
        toplevels.set(handleId, { appId: "", title: "", activated: false });
      } else if (toplevels.has(objId)) {
        const entry = toplevels.get(objId);
        if (opcode === 0 /* title */) {
          entry.title = wlReadString(payload, 0).value;
        } else if (opcode === 1 /* app_id */) {
          entry.appId = wlReadString(payload, 0).value;
        } else if (opcode === 4 /* state */) {
          const { values } = wlReadArrayU32(payload, 0);
          entry.activated = values.includes(WLR_TOPLEVEL_STATE_ACTIVATED);
        } else if (opcode === 5 /* done */) {
          if (entry.activated) {
            activeHandleId = objId;
            emitCurrentState();
          } else if (activeHandleId === objId) {
            // Re-scan in case another toplevel is activated
            let nextActive = null;
            for (const [id, t] of toplevels.entries()) {
              if (t.activated) {
                nextActive = id;
                break;
              }
            }
            activeHandleId = nextActive;
            emitCurrentState();
          }
        } else if (opcode === 6 /* closed */) {
          toplevels.delete(objId);
          if (activeHandleId === objId) {
            activeHandleId = null;
          }
        }
      } else if (objId === idleNotificationId) {
        if (opcode === 0 /* idled */) {
          isIdle = true;
          emitCurrentState();
        } else if (opcode === 1 /* resumed */) {
          isIdle = false;
          emitCurrentState();
        }
      }
    }
  });

  sock.on("error", (err) => {
    if (!stopped && typeof onError === "function") onError(err);
  });

  const lockPollTimer = setInterval(async () => {
    const locked = await checkLogindLocked();
    if (locked !== isLocked) {
      isLocked = locked;
      emitCurrentState();
    }
  }, 15_000);
  lockPollTimer.unref?.();

  const flushTimer = setInterval(() => {
    persistFlush(false);
  }, flushIntervalMs);
  flushTimer.unref?.();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(lockPollTimer);
    clearInterval(flushTimer);
    persistFlush(true);
    try { sock.end(); } catch {}
    try { sock.destroy(); } catch {}
  };

  return { stop, aggregator };
}
