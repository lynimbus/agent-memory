import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.mjs";

export const execFileAsync = promisify(execFile);

export function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-test-"));
  const almaDir = path.join(root, "alma");
  const piDir = path.join(root, "pi");
  const agyDir = path.join(root, "agy");
  const brainDir = path.join(agyDir, "brain");
  fs.mkdirSync(almaDir, { recursive: true });
  fs.mkdirSync(piDir, { recursive: true });
  fs.mkdirSync(path.join(brainDir, "conv-1", ".system_generated", "logs"), { recursive: true });

  // Seed Alma SQLite DB
  const almaDbPath = path.join(almaDir, "chat_threads.db");
  const almaDb = new DatabaseSync(almaDbPath);
  almaDb.exec(`
    CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, message TEXT, created_at TEXT);
  `);
  const now = new Date().toISOString();
  almaDb.prepare("INSERT INTO chat_threads VALUES (?, ?, ?, ?)").run("t1", "NixOS 内存排查", now, now);
  almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
    "m1",
    "t1",
    JSON.stringify({ role: "user", parts: [{ type: "text", text: "如何用 valgrind 复现 sing-box 内存泄漏？" }] }),
    now,
  );
  almaDb.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?)").run(
    "m2",
    "t1",
    JSON.stringify({ role: "assistant", parts: [{ type: "text", text: "复现命令：valgrind --leak-check=full sing-box run -c test.json" }] }),
    now,
  );
  almaDb.close();

  // Seed Antigravity transcript.jsonl
  fs.writeFileSync(
    path.join(brainDir, "conv-1", ".system_generated", "logs", "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: now,
        content: "<USER_REQUEST>\n帮我把 modules/ai/memory.nix 接入 Magpie\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: now,
        model: "gemini-4-neon",
        content: "已配置 Magpie 端口 127.0.0.1:3425，Dreaming 使用 group/all。",
      }),
    ].join("\n") + "\n",
  );

  // Seed existing Magpie rules in Pi AGENTS.md and Antigravity GEMINI.md
  const magpieRule = "<!-- magpie:begin -->\n- This host runs NixOS.\n<!-- magpie:end -->\n";
  fs.writeFileSync(path.join(piDir, "AGENTS.md"), magpieRule);
  fs.writeFileSync(path.join(agyDir, "GEMINI.md"), magpieRule);

  const cfg = loadConfig({
    dataDir: path.join(root, "state"),
    sources: {
      alma: { enable: true, dbPath: almaDbPath },
      obelisk: { enable: false, dbPath: path.join(root, "missing.sqlite") },
      antigravity: { enable: true, brainDir },
    },
    targets: {
      alma: { enable: true, dir: almaDir, memoryFile: path.join(almaDir, "MEMORY.md"), apiUrl: "http://127.0.0.1:1" },
      pi: { enable: true, dir: piDir, agentsFile: path.join(piDir, "AGENTS.md") },
      antigravity: { enable: true, geminiFile: path.join(agyDir, "GEMINI.md"), mcpConfigPath: path.join(agyDir, "mcp_config.json") },
    },
  });

  return { root, cfg, almaDir, piDir, agyDir };
}

export function createObeliskDb(dbPath, { sessions = [], messages = [] } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT,
      title TEXT,
      project_path TEXT,
      started_at TEXT,
      ended_at TEXT,
      message_count INTEGER
    );
    CREATE TABLE messages (
      uuid TEXT PRIMARY KEY,
      session_id TEXT,
      role TEXT,
      text TEXT,
      timestamp TEXT,
      visibility TEXT,
      is_meta INTEGER
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid');
  `);
  const insSess = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const s of sessions) {
    insSess.run(s.id, s.source, s.title ?? "", s.project_path ?? null, s.started_at, s.ended_at ?? s.started_at, s.message_count ?? 0);
  }
  const insMsg = db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insFts = db.prepare("INSERT INTO messages_fts (rowid, text) VALUES (?, ?)");
  for (const m of messages) {
    const info = insMsg.run(
      m.uuid,
      m.session_id,
      m.role ?? "user",
      m.text,
      m.timestamp,
      m.visibility ?? "visible",
      m.is_meta ?? 0,
    );
    if (m.text) {
      insFts.run(info.lastInsertRowid, m.text);
    }
  }
  db.close();
}

export function withEnv(vars, fn) {
  const keys = [
    "AGENT_MEMORY_CONFIG",
    "AGENT_MEMORY_EXCLUDED_PROJECTS",
    "AGENT_MEMORY_DATA_DIR",
    "AGENT_MEMORY_PROVIDER",
    "AGENT_MEMORY_API_URL",
    "AGENT_MEMORY_API_KEY",
    "AGENT_MEMORY_API_KEY_FILE",
    "AGENT_MEMORY_DREAM_MODEL",
    "AGENT_MEMORY_REC_MODEL",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OLLAMA_API_KEY",
  ];
  const saved = new Map();
  for (const k of keys) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function makeAgyFixture(convIds = ["conv-1"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-agy-"));
  const brainDir = path.join(root, "brain");
  const transcriptPaths = {};
  for (const convId of convIds) {
    const logDir = path.join(brainDir, convId, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    transcriptPaths[convId] = path.join(logDir, "transcript.jsonl");
  }
  const cfg = loadConfig({
    dataDir: path.join(root, "state"),
    sources: {
      alma: { enable: false, dbPath: path.join(root, "missing-alma.db") },
      obelisk: { enable: false, dbPath: path.join(root, "missing-obelisk.db") },
      antigravity: { enable: true, brainDir },
    },
  });
  return { root, cfg, brainDir, transcriptPaths };
}

export function createObeliskFixtureDb(dbPath) {
  const obDb = new DatabaseSync(dbPath);
  obDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT,
      title TEXT,
      project_path TEXT,
      started_at TEXT,
      ended_at TEXT,
      message_count INTEGER
    );
    CREATE TABLE messages (
      uuid TEXT PRIMARY KEY,
      session_id TEXT,
      role TEXT,
      text TEXT,
      timestamp TEXT,
      visibility TEXT,
      is_meta INTEGER
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      text,
      content = 'messages',
      content_rowid = 'rowid',
      tokenize = 'unicode61'
    );
  `);
  return obDb;
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

export async function waitForCondition(predicate, timeoutMs = 2000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

export function createMinimalObeliskDb(dbPath, { sessions = [], messages = [] } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        title TEXT,
        project_path TEXT,
        started_at TEXT,
        ended_at TEXT,
        message_count INTEGER DEFAULT 0
      );
      CREATE TABLE messages (
        uuid TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT,
        timestamp TEXT,
        visibility TEXT DEFAULT 'visible',
        is_meta INTEGER DEFAULT 0
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid');
      CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
    `);
    const insSess = db.prepare(
      "INSERT INTO sessions (id, source, title, project_path, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const s of sessions) {
      insSess.run(s.id, s.source, s.title, s.project_path ?? null, s.started_at, s.ended_at ?? s.started_at, s.message_count ?? 1);
    }
    const insMsg = db.prepare(
      "INSERT INTO messages (uuid, session_id, role, text, timestamp, visibility, is_meta) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const m of messages) {
      insMsg.run(m.uuid, m.session_id, m.role, m.text, m.timestamp, m.visibility ?? "visible", m.is_meta ?? 0);
    }
  } finally {
    db.close();
  }
}
