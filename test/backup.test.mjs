import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";
import { formatOutput } from "../bin/agent-memory.mjs";
import { collectAll } from "../src/collectors.mjs";
import { getHeadCommit, runDreaming } from "../src/dreaming.mjs";
import { refreshRecentConversations } from "../src/recent.mjs";
import { makeFixture } from "./helpers.mjs";

test("CLI backup run/list/status creates verified VACUUM INTO snapshots with memory.bundle, manifest checksums, 0o700/0o600 permissions, --out, --keep pruning, and TTY/JSON output", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "backup-config.json");

  try {
    // Populate archive.sqlite, memory/.git (2 commits), RECENT.md, and state.json
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Commit 1 memory",
        index_md: "- [2026-12-22 | alma | alma:t1] commit 1",
        summary: "commit 1",
      }),
    });
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Commit 2 memory",
        index_md: "- [2026-12-23 | alma | alma:t1] commit 2",
        summary: "commit 2",
      }),
    });
    refreshRecentConversations(cfg);
    fs.writeFileSync(cfg.statePath, JSON.stringify({ lastSync: "2026-12-23T00:00:00Z" }), { mode: 0o600 });

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: {
          alma: { enable: false },
          pi: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    // 1. Default backup run into <dataDir>/backups
    const runRes = spawnSync(process.execPath, [cliPath, "backup", "run", "--json", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(runRes.status, 0, runRes.stderr);
    const runData = JSON.parse(runRes.stdout);
    assert.equal(runData.action, "run");
    assert.equal(runData.backupDir, path.join(cfg.dataDir, "backups"));
    assert.equal(runData.snapshot.sqlite.present, true);
    assert.equal(runData.snapshot.sqlite.quickCheck, "ok");
    assert.equal(runData.snapshot.git.present, true);
    assert.ok(runData.snapshot.git.head, "snapshot should record gitHead");

    const snapDir = runData.snapshot.path;
    assert.ok(fs.existsSync(path.join(snapDir, "archive.sqlite")));
    assert.ok(fs.existsSync(path.join(snapDir, "memory", "MEMORY.md")));
    assert.ok(fs.existsSync(path.join(snapDir, "memory", "INDEX.md")));
    assert.ok(fs.existsSync(path.join(snapDir, "memory.bundle")));
    assert.ok(fs.existsSync(path.join(snapDir, "RECENT.md")));
    assert.ok(fs.existsSync(path.join(snapDir, "state.json")));
    assert.ok(fs.existsSync(path.join(snapDir, "manifest.json")));

    // Verify 0o700 dir permissions and 0o600 file permissions (Unix)
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(runData.backupDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(snapDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(snapDir, "memory")).mode & 0o777, 0o700);
      for (const rel of ["archive.sqlite", "memory/MEMORY.md", "memory/INDEX.md", "memory.bundle", "RECENT.md", "state.json", "manifest.json"]) {
        assert.equal(fs.statSync(path.join(snapDir, rel)).mode & 0o777, 0o600, `${rel} should be 0o600`);
      }
    }

    // Verify manifest structure and checksums
    const manifest = JSON.parse(fs.readFileSync(path.join(snapDir, "manifest.json"), "utf8"));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.sqlite.quickCheck, "ok");
    assert.equal(manifest.git.bundle, "memory.bundle");
    assert.ok(manifest.files["archive.sqlite"]?.sha256);
    assert.ok(manifest.files["memory.bundle"]?.sha256);

    // 2. backup list & backup status (JSON + TTY formatting)
    const listRes = spawnSync(process.execPath, [cliPath, "backup", "list", "--json", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(listRes.status, 0, listRes.stderr);
    const listData = JSON.parse(listRes.stdout);
    assert.equal(listData.count, 1);
    assert.equal(listData.snapshots[0].id, runData.snapshot.snapshotId);

    const statusRes = spawnSync(process.execPath, [cliPath, "backup", "status", "--json", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusData = JSON.parse(statusRes.stdout);
    assert.equal(statusData.snapshotCount, 1);
    assert.equal(statusData.latest.id, runData.snapshot.snapshotId);

    // TTY formatting check
    assert.match(formatOutput("backup", runData, { isTTY: true, json: false }), /Backup complete/);
    assert.match(formatOutput("backup", listData, { isTTY: true, json: false }), /Backups in/);
    assert.match(formatOutput("backup", statusData, { isTTY: true, json: false }), /Backup Status/);

    // 3. Custom --out directory and --keep retention pruning
    const customOut = path.join(root, "custom-backups");
    const r1 = spawnSync(process.execPath, [cliPath, "backup", "run", "--out", customOut, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(r1.status, 0, r1.stderr);
    const r2 = spawnSync(process.execPath, [cliPath, "backup", "run", "--out", customOut, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(r2.status, 0, r2.stderr);
    const r3 = spawnSync(process.execPath, [cliPath, "backup", "run", "--out", customOut, "--keep", "2", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(r3.status, 0, r3.stderr);
    const r3Data = JSON.parse(r3.stdout);
    assert.equal(r3Data.keep, 2);
    assert.equal(r3Data.pruned.length, 1);

    const listCustom = spawnSync(process.execPath, [cliPath, "backup", "list", "--out", customOut, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(listCustom.status, 0, listCustom.stderr);
    const listCustomData = JSON.parse(listCustom.stdout);
    assert.equal(listCustomData.count, 2);

    // Invalid --keep rejected
    const badKeep = spawnSync(process.execPath, [cliPath, "backup", "run", "--keep", "0", "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(badKeep.status, 0);
    assert.match(badKeep.stderr, /Invalid --keep/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI restore --dry-run previews without mutating disk, and validation rejects tampered checksums and corrupt SQLite", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "restore-validate-config.json");

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Original snapshot memory",
        index_md: "- [2026-12-23 | alma | alma:t1] original",
        summary: "original commit",
      }),
    });
    fs.writeFileSync(cfg.statePath, JSON.stringify({ marker: "original" }), { mode: 0o600 });

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: { alma: { enable: false }, pi: { enable: false }, antigravity: { enable: false } },
      }),
    );

    const bakRes = spawnSync(process.execPath, [cliPath, "backup", "run", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(bakRes.status, 0, bakRes.stderr);
    const snapDir = JSON.parse(bakRes.stdout).snapshot.path;

    // Modify live MEMORY.md after backup
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Live modified memory\n", { mode: 0o600 });

    // 1. restore --dry-run succeeds and does not modify live files or create -pre-restore copy
    const dryRes = spawnSync(process.execPath, [cliPath, "restore", snapDir, "--dry-run", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryData = JSON.parse(dryRes.stdout);
    assert.equal(dryData.dryRun, true);
    assert.equal(dryData.manifestVerified, true);
    assert.equal(dryData.sqliteCheck, "ok");
    assert.equal(dryData.plan.archiveSqlite.action, "replace");
    assert.equal(dryData.plan.memoryGit.action, "replace");
    assert.match(formatOutput("restore", dryData, { isTTY: true, json: false }), /Restore preview \(dry-run/);
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8"), "## Profile\n- Live modified memory\n");
    const preRestoreDirs = fs.readdirSync(path.join(cfg.dataDir, "backups")).filter((n) => n.endsWith("-pre-restore"));
    assert.equal(preRestoreDirs.length, 0, "--dry-run must not create pre-restore safety copies");

    // 2. Tampered file checksum fails validation without touching live files
    const tamperedDir = path.join(root, "tampered-snap");
    fs.cpSync(snapDir, tamperedDir, { recursive: true });
    fs.writeFileSync(path.join(tamperedDir, "state.json"), JSON.stringify({ marker: "tampered" }));
    const tamperRes = spawnSync(process.execPath, [cliPath, "restore", tamperedDir, "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(tamperRes.status, 0);
    assert.match(tamperRes.stderr, /Checksum mismatch|Size mismatch/);
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8"), "## Profile\n- Live modified memory\n");

    // 3. Corrupted archive.sqlite fails PRAGMA quick_check even if manifest checksum matches
    const corruptDir = path.join(root, "corrupt-sqlite-snap");
    fs.cpSync(snapDir, corruptDir, { recursive: true });
    const corruptBuf = Buffer.from("not a valid sqlite database file at all");
    fs.writeFileSync(path.join(corruptDir, "archive.sqlite"), corruptBuf);
    const corruptManifest = JSON.parse(fs.readFileSync(path.join(corruptDir, "manifest.json"), "utf8"));
    corruptManifest.files["archive.sqlite"] = {
      sha256: crypto.createHash("sha256").update(corruptBuf).digest("hex"),
      size: corruptBuf.length,
    };
    fs.writeFileSync(path.join(corruptDir, "manifest.json"), JSON.stringify(corruptManifest, null, 2));
    const corruptRes = spawnSync(process.execPath, [cliPath, "restore", corruptDir, "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(corruptRes.status, 0);
    assert.match(corruptRes.stderr, /PRAGMA quick_check/);
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8"), "## Profile\n- Live modified memory\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI restore recovers from corrupted live DB with -pre-restore safety copy, WAL sidecar cleanup, target refresh, and working status/history/rollback --dry-run", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "restore-e2e-config.json");
  const claudeDir = path.join(root, ".claude");
  const claudeFile = path.join(claudeDir, "CLAUDE.md");

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Snapshot v1 memory",
        index_md: "- [2026-12-22 | alma | alma:t1] v1",
        summary: "v1 commit",
      }),
    });
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Snapshot v2 memory",
        index_md: "- [2026-12-23 | alma | alma:t1] v2",
        summary: "v2 commit",
      }),
    });
    refreshRecentConversations(cfg);
    fs.writeFileSync(cfg.statePath, JSON.stringify({ version: "v2" }), { mode: 0o600 });

    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: {
          alma: { enable: false },
          pi: { enable: false },
          antigravity: { enable: false },
          claude: { enable: true, dir: claudeDir, claudeFile, mcpConfigPath: path.join(root, ".claude.json"), injectPrompt: true },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    const expectedHead = getHeadCommit(cfg.repoDir);
    const bakRes = spawnSync(process.execPath, [cliPath, "backup", "run", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(bakRes.status, 0, bakRes.stderr);
    const snapId = JSON.parse(bakRes.stdout).snapshot.snapshotId;

    // Simulate disaster: corrupt live archive.sqlite, plant stale WAL/SHM sidecars, wipe memory/.git and state.json
    fs.writeFileSync(cfg.archiveDbPath, "corrupted live sqlite bytes");
    fs.writeFileSync(`${cfg.archiveDbPath}-wal`, "stale wal frames");
    fs.writeFileSync(`${cfg.archiveDbPath}-shm`, "stale shm bytes");
    fs.rmSync(cfg.repoDir, { recursive: true, force: true });
    fs.writeFileSync(cfg.statePath, JSON.stringify({ version: "broken" }));

    // Restore by snapshot ID
    const restoreRes = spawnSync(process.execPath, [cliPath, "restore", snapId, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    const restoreData = JSON.parse(restoreRes.stdout);
    assert.equal(restoreData.dryRun, false);
    assert.equal(restoreData.restored.archiveSqlite, true);
    assert.equal(restoreData.restored.gitHistory, true);
    assert.equal(restoreData.restored.gitHead, expectedHead);
    assert.equal(restoreData.restored.recentMd, true);
    assert.equal(restoreData.restored.stateJson, true);
    assert.equal(restoreData.removedSidecars.length, 2);

    // Pre-restore safety copy exists with 0o700/0o600 permissions
    assert.ok(restoreData.preRestore.path.endsWith("-pre-restore"));
    assert.ok(fs.existsSync(restoreData.preRestore.path));
    assert.ok(fs.existsSync(path.join(restoreData.preRestore.path, "archive.sqlite")));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(restoreData.preRestore.path).mode & 0o777, 0o700);
      assert.equal(fs.statSync(cfg.archiveDbPath).mode & 0o777, 0o600);
    }

    // Stale WAL/SHM sidecars were cleaned up
    assert.equal(fs.existsSync(`${cfg.archiveDbPath}-wal`), false);
    assert.equal(fs.existsSync(`${cfg.archiveDbPath}-shm`), false);

    // Target was refreshed with restored memory
    assert.ok(fs.existsSync(claudeFile));
    assert.ok(fs.readFileSync(claudeFile, "utf8").includes("Snapshot v2 memory"));

    // Post-restore status, history, and rollback --dry-run all succeed with the restored commit graph
    const statusAfter = spawnSync(process.execPath, [cliPath, "status", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(statusAfter.status, 0, statusAfter.stderr);
    const statusJson = JSON.parse(statusAfter.stdout);
    assert.equal(statusJson.gitHead, expectedHead);
    assert.ok(statusJson.l2.local.sessionCount > 0);

    const historyAfter = spawnSync(process.execPath, [cliPath, "history", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(historyAfter.status, 0, historyAfter.stderr);
    const commits = JSON.parse(historyAfter.stdout);
    assert.equal(commits.length, 2);
    assert.equal(commits[0].subject, "memory(dream): v2 commit");
    assert.equal(commits[1].subject, "memory(dream): v1 commit");

    const rollbackPreview = spawnSync(process.execPath, [cliPath, "rollback", "HEAD~1", "--dry-run", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(rollbackPreview.status, 0, rollbackPreview.stderr);
    const rbJson = JSON.parse(rollbackPreview.stdout);
    assert.equal(rbJson.dryRun, true);
    assert.equal(rbJson.commit.subject, "memory(dream): v1 commit");

    // Verify --no-inject skips target refresh
    fs.writeFileSync(claudeFile, "custom untouched content\n");
    const noInjectRes = spawnSync(process.execPath, [cliPath, "restore", snapId, "--no-inject", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(noInjectRes.status, 0, noInjectRes.stderr);
    const noInjectData = JSON.parse(noInjectRes.stdout);
    assert.equal(noInjectData.inject, null);
    assert.equal(fs.readFileSync(claudeFile, "utf8"), "custom untouched content\n");
    assert.match(formatOutput("restore", noInjectData, { isTTY: true, json: false }), /Restore complete/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI restore aborts cleanly when agent-memory.lock or dream.lock is held by a live process", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "restore-lock-config.json");

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Locked test memory",
        index_md: "- [2026-12-23 | alma | alma:t1] locked",
        summary: "locked commit",
      }),
    });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: cfg.dataDir,
        sources: {
          alma: { enable: false },
          obelisk: { enable: false },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
        targets: { alma: { enable: false }, pi: { enable: false }, antigravity: { enable: false } },
      }),
    );

    const bakRes = spawnSync(process.execPath, [cliPath, "backup", "run", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(bakRes.status, 0, bakRes.stderr);
    const snapDir = JSON.parse(bakRes.stdout).snapshot.path;

    // Modify live file to verify it remains untouched on lock contention
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Untouched while locked\n", { mode: 0o600 });

    // 1. Hold agent-memory.lock with current live PID
    fs.writeFileSync(cfg.lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
    const res1 = spawnSync(process.execPath, [cliPath, "restore", snapDir, "--no-inject", "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(res1.status, 0);
    assert.match(res1.stderr, /lock is held by PID/);
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8"), "## Profile\n- Untouched while locked\n");
    fs.rmSync(cfg.lockPath, { force: true });

    // 2. Hold dream.lock with current live PID
    fs.writeFileSync(cfg.dreamLockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
    const res2 = spawnSync(process.execPath, [cliPath, "restore", snapDir, "--no-inject", "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(res2.status, 0);
    assert.match(res2.stderr, /lock is held by PID/);
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8"), "## Profile\n- Untouched while locked\n");
    fs.rmSync(cfg.dreamLockPath, { force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const backupScriptPath = path.resolve("pkgs/agent-memory-backup/agent-memory-backup.sh");
const canRunBackupScriptTest =
  process.platform !== "win32" &&
  fs.existsSync(backupScriptPath) &&
  ["bash", "git", "rsync", "flock"].every((cmd) => spawnSync("which", [cmd], { encoding: "utf8" }).status === 0);

test("agent-memory-backup.sh uses single-pass VACUUM INTO for WAL rows and skips unchanged/unaffected artifacts via scoped fingerprint gate", { skip: !canRunBackupScriptTest }, () => {
  const scriptPath = backupScriptPath;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-backup-sh-"));

  const which = (cmd) => {
    const r = spawnSync("which", [cmd], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };

  try {
    const realGit = which("git");
    const realSqlite3 = which("sqlite3");
    const realZstd = which("zstd");
    assert.ok(realGit, "git must be installed");

    const shimDir = path.join(root, "bin");
    const logFile = path.join(root, "calls.log");
    fs.mkdirSync(shimDir, { recursive: true });

    // Instrumented git wrapper (logs `bundle create` invocations)
    const gitShim = path.join(shimDir, "git");
    fs.writeFileSync(
      gitShim,
      `#!/usr/bin/env bash
set -euo pipefail
for ((i=1; i<=$#; i++)); do
  if [[ "\${!i}" == "bundle" ]]; then
    next=$((i + 1))
    if (( next <= $# )) && [[ "\${!next}" == "create" ]]; then
      printf 'git-bundle-create %s\\n' "$*" >> ${JSON.stringify(logFile)}
    fi
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
      { mode: 0o755 },
    );

    // Instrumented sqlite3 wrapper (delegates to real sqlite3 when installed, or node:sqlite fallback)
    const sqliteShim = path.join(shimDir, "sqlite3");
    if (realSqlite3) {
      fs.writeFileSync(
        sqliteShim,
        `#!/usr/bin/env bash
set -euo pipefail
printf 'sqlite3 %s\\n' "$*" >> ${JSON.stringify(logFile)}
exec ${JSON.stringify(realSqlite3)} "$@"
`,
        { mode: 0o755 },
      );
    } else {
      fs.writeFileSync(
        sqliteShim,
        `#!${process.execPath}
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, "sqlite3 " + args.join(" ") + "\\n");
const dbPath = args[0];
const db = new DatabaseSync(dbPath, { timeout: 10000 });
try {
  for (const cmd of args.slice(1)) {
    if (cmd.startsWith(".timeout ")) {
      const ms = Number(cmd.split(/\\s+/)[1] || 10000);
      db.exec(\`PRAGMA busy_timeout = \${ms};\`);
    } else if (/^PRAGMA\\s+quick_check/i.test(cmd)) {
      const rows = db.prepare(cmd).all();
      for (const row of rows) console.log(Object.values(row)[0]);
    } else {
      db.exec(cmd);
    }
  }
} finally {
  db.close();
}
`,
        { mode: 0o755 },
      );
    }

    // Instrumented zstd wrapper (delegates to real zstd when installed, or node:zlib fallback)
    const zstdShim = path.join(shimDir, "zstd");
    if (realZstd) {
      fs.writeFileSync(
        zstdShim,
        `#!/usr/bin/env bash
set -euo pipefail
printf 'zstd %s\\n' "$*" >> ${JSON.stringify(logFile)}
exec ${JSON.stringify(realZstd)} "$@"
`,
        { mode: 0o755 },
      );
    } else {
      fs.writeFileSync(
        zstdShim,
        `#!${process.execPath}
import fs from "node:fs";
import zlib from "node:zlib";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, "zstd " + args.join(" ") + "\\n");
let decompress = false;
let outPath = null;
let inPath = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-d") decompress = true;
  else if (a === "-o") outPath = args[++i];
  else if (!a.startsWith("-")) inPath = a;
}
const input = fs.readFileSync(inPath);
const output = decompress ? zlib.zstdDecompressSync(input) : zlib.zstdCompressSync(input);
fs.writeFileSync(outPath, output);
`,
        { mode: 0o755 },
      );
    }

    const fakeHome = path.join(root, "home");
    const bareRepo = path.join(root, "backup.git");
    const seedClone = path.join(root, "seed-clone");
    const dataDir = path.join(root, "data");
    // Include a single quote in CACHE_DIR to verify SQL escaping in VACUUM INTO
    const cacheDir = path.join(root, "cache'dir");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(dataDir, "memory"), { recursive: true });

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${shimDir}:${process.env.PATH || ""}`,
      AGENT_MEMORY_DATA_DIR: dataDir,
      AGENT_MEMORY_BACKUP_CACHE: cacheDir,
      AGENT_MEMORY_BACKUP_REPO: `file://${bareRepo}`,
      AGENT_MEMORY_BACKUP_BRANCH: "main",
      AGENT_MEMORY_BACKUP_SUBDIR: "agent-memory",
      AGENT_MEMORY_BACKUP_RETRY_DELAY: "0",
    };

    const runGit = (args, cwd) => {
      const r = spawnSync(realGit, args, { cwd, env: baseEnv, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout.trim();
    };

    runGit(["config", "--global", "user.name", "backup-tester"]);
    runGit(["config", "--global", "user.email", "backup-tester@local"]);
    runGit(["config", "--global", "init.defaultBranch", "main"]);

    // 1. Seed bare remote repository with an unrelated sibling dir (alma/)
    runGit(["init", "--bare", bareRepo]);
    runGit(["clone", bareRepo, seedClone]);
    fs.mkdirSync(path.join(seedClone, "alma"), { recursive: true });
    fs.writeFileSync(path.join(seedClone, "alma", "keep.txt"), "keep-alma-intact\n");
    runGit(["add", "-A"], seedClone);
    runGit(["commit", "-m", "seed sibling"], seedClone);
    runGit(["push", "origin", "main"], seedClone);

    // 2. Seed DATA_DIR with WAL-mode archive.sqlite (with uncheckpointed WAL rows), memory/.git, RECENT.md, state.json
    fs.writeFileSync(path.join(dataDir, "memory", "MEMORY.md"), "# Memory v1\n");
    fs.writeFileSync(path.join(dataDir, "memory", "ephemeral.lock"), "lock\n");
    runGit(["init"], path.join(dataDir, "memory"));
    runGit(["add", "MEMORY.md"], path.join(dataDir, "memory"));
    runGit(["commit", "-m", "memory v1"], path.join(dataDir, "memory"));
    fs.writeFileSync(path.join(dataDir, "RECENT.md"), "# Recent v1\n");
    fs.writeFileSync(path.join(dataDir, "state.json"), '{"v":1}\n');

    const dbPath = path.join(dataDir, "archive.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA wal_autocheckpoint = 0;");
    db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, body TEXT);");
    db.exec("INSERT INTO entries VALUES (1, 'checkpointed-row');");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    // Leave row 2 uncheckpointed in archive.sqlite-wal while keeping connection open
    db.exec("INSERT INTO entries VALUES (2, 'uncheckpointed-wal-row');");
    assert.ok(fs.existsSync(`${dbPath}-wal`), "archive.sqlite-wal should exist");
    assert.ok(fs.statSync(`${dbPath}-wal`).size > 0, "archive.sqlite-wal should contain uncheckpointed frames");

    const clearLog = () => fs.writeFileSync(logFile, "");
    const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) : []);
    const runBackup = () => spawnSync("bash", [scriptPath], { env: baseEnv, encoding: "utf8" });

    try {
      // --- Run 1: Initial backup exports WAL rows via single-pass VACUUM INTO ---
      clearLog();
      const r1 = runBackup();
      assert.equal(r1.status, 0, `run 1 failed: ${r1.stderr}`);
      assert.match(r1.stdout, /pushed to/);

      const log1 = readLog();
      const sqliteCalls1 = log1.filter((l) => l.startsWith("sqlite3 "));
      const zstdCalls1 = log1.filter((l) => l.startsWith("zstd "));
      const bundleCalls1 = log1.filter((l) => l.startsWith("git-bundle-create "));
      assert.equal(sqliteCalls1.length, 2, `expected VACUUM INTO + quick_check, got: ${sqliteCalls1.join(" | ")}`);
      assert.match(sqliteCalls1[0], /\.timeout 10000/);
      assert.match(sqliteCalls1[0], /VACUUM INTO /);
      assert.doesNotMatch(sqliteCalls1[0], /\.backup\b/);
      assert.match(sqliteCalls1[1], /PRAGMA quick_check;/);
      assert.equal(zstdCalls1.length, 1);
      assert.equal(bundleCalls1.length, 1);

      // Verify remote snapshot contains uncheckpointed WAL row and passes PRAGMA quick_check
      const verifyClone1 = path.join(root, "verify-1");
      runGit(["clone", bareRepo, verifyClone1]);
      assert.equal(fs.readFileSync(path.join(verifyClone1, "alma", "keep.txt"), "utf8"), "keep-alma-intact\n");
      assert.equal(fs.readFileSync(path.join(verifyClone1, "agent-memory", "memory", "MEMORY.md"), "utf8"), "# Memory v1\n");
      assert.equal(fs.existsSync(path.join(verifyClone1, "agent-memory", "memory", "ephemeral.lock")), false);
      assert.ok(fs.existsSync(path.join(verifyClone1, "agent-memory", "memory.bundle")));
      assert.ok(fs.existsSync(path.join(verifyClone1, "agent-memory", "archive.sqlite.zst")));
      assert.equal(fs.existsSync(path.join(verifyClone1, "agent-memory", "archive.sqlite")), false);

      const restoredDbPath = path.join(root, "restored.sqlite");
      fs.writeFileSync(restoredDbPath, zlib.zstdDecompressSync(fs.readFileSync(path.join(verifyClone1, "agent-memory", "archive.sqlite.zst"))));
      const restoredDb = new DatabaseSync(restoredDbPath, { readOnly: true });
      try {
        const qc = restoredDb.prepare("PRAGMA quick_check;").all();
        assert.equal(Object.values(qc[0])[0], "ok");
        const rows = restoredDb.prepare("SELECT id, body FROM entries ORDER BY id").all();
        assert.deepEqual(
          rows.map((r) => ({ id: r.id, body: r.body })),
          [
            { id: 1, body: "checkpointed-row" },
            { id: 2, body: "uncheckpointed-wal-row" },
          ],
        );
      } finally {
        restoredDb.close();
      }

      // No stale temp staging directories left in CACHE_DIR
      const staleTemps = fs.readdirSync(cacheDir).filter((n) => n.startsWith("archive."));
      assert.deepEqual(staleTemps, [], "temporary archive staging directory must be cleaned up");

      // --- Run 2: Unchanged run exits cleanly with zero sqlite3, zstd, or git bundle create calls ---
      const headBeforeNoop = runGit(["--git-dir", bareRepo, "rev-parse", "refs/heads/main"]);
      clearLog();
      const r2 = runBackup();
      assert.equal(r2.status, 0, `run 2 failed: ${r2.stderr}`);
      assert.match(r2.stdout, /agent-memory-backup: no changes/);
      assert.equal(runGit(["--git-dir", bareRepo, "rev-parse", "refs/heads/main"]), headBeforeNoop);
      assert.deepEqual(readLog(), [], "unchanged run must execute zero sqlite3, zstd, or git bundle create commands");

      // --- Run 3: Modifying only RECENT.md & MEMORY.md (even with identical size & mtime) skips sqlite3, zstd, and git bundle create ---
      const prevMemoryStat = fs.statSync(path.join(dataDir, "memory", "MEMORY.md"));
      fs.writeFileSync(path.join(dataDir, "RECENT.md"), "# Recent v2\n");
      fs.writeFileSync(path.join(dataDir, "memory", "MEMORY.md"), "# Memory v2\n");
      fs.utimesSync(path.join(dataDir, "memory", "MEMORY.md"), prevMemoryStat.atime, prevMemoryStat.mtime);
      clearLog();
      const r3 = runBackup();
      assert.equal(r3.status, 0, `run 3 failed: ${r3.stderr}`);
      assert.match(r3.stdout, /pushed to/);
      assert.deepEqual(readLog(), [], "markdown/state-only change must not re-run sqlite3, zstd, or git bundle create");

      const verifyClone3 = path.join(root, "verify-3");
      runGit(["clone", bareRepo, verifyClone3]);
      assert.equal(fs.readFileSync(path.join(verifyClone3, "agent-memory", "RECENT.md"), "utf8"), "# Recent v2\n");
      assert.equal(fs.readFileSync(path.join(verifyClone3, "agent-memory", "memory", "MEMORY.md"), "utf8"), "# Memory v2\n");

      // --- Run 4: Committing in memory/.git rebuilds memory.bundle without re-running sqlite3 or zstd ---
      runGit(["add", "MEMORY.md"], path.join(dataDir, "memory"));
      runGit(["commit", "-m", "memory v2"], path.join(dataDir, "memory"));
      clearLog();
      const r4 = runBackup();
      assert.equal(r4.status, 0, `run 4 failed: ${r4.stderr}`);
      assert.match(r4.stdout, /pushed to/);
      const log4 = readLog();
      assert.equal(log4.filter((l) => l.startsWith("git-bundle-create ")).length, 1);
      assert.equal(log4.filter((l) => l.startsWith("sqlite3 ")).length, 0);
      assert.equal(log4.filter((l) => l.startsWith("zstd ")).length, 0);

      // --- Run 5: Deleting cache fingerprint file forces full single-pass export, then re-caches ---
      const fpFiles = fs.readdirSync(cacheDir).filter((n) => n.startsWith("fingerprint-") && n.endsWith(".state"));
      assert.equal(fpFiles.length, 1, "expected one scoped fingerprint file in CACHE_DIR");
      fs.rmSync(path.join(cacheDir, fpFiles[0]));

      clearLog();
      const r5 = runBackup();
      assert.equal(r5.status, 0, `run 5 failed: ${r5.stderr}`);
      const log5 = readLog();
      assert.equal(log5.filter((l) => l.startsWith("sqlite3 ") && l.includes("VACUUM INTO")).length, 1);
      assert.equal(log5.filter((l) => l.startsWith("zstd ")).length, 1);
      assert.equal(log5.filter((l) => l.startsWith("git-bundle-create ")).length, 1);
      assert.ok(fs.existsSync(path.join(cacheDir, fpFiles[0])), "fingerprint file should be recreated after parity/push");

      // Immediate follow-up run should skip again
      clearLog();
      const r5b = runBackup();
      assert.equal(r5b.status, 0, `run 5b failed: ${r5b.stderr}`);
      assert.match(r5b.stdout, /agent-memory-backup: no changes/);
      assert.deepEqual(readLog(), []);

      // --- Run 6: Removing archive.sqlite.zst from remote branch forces single-pass export ---
      const remoteEditClone = path.join(root, "remote-edit");
      runGit(["clone", bareRepo, remoteEditClone]);
      fs.rmSync(path.join(remoteEditClone, "agent-memory", "archive.sqlite.zst"));
      runGit(["add", "-A"], remoteEditClone);
      runGit(["commit", "-m", "remove remote archive"], remoteEditClone);
      runGit(["push", "origin", "main"], remoteEditClone);

      clearLog();
      const r6 = runBackup();
      assert.equal(r6.status, 0, `run 6 failed: ${r6.stderr}`);
      assert.match(r6.stdout, /pushed to/);
      const log6 = readLog();
      assert.equal(log6.filter((l) => l.startsWith("sqlite3 ") && l.includes("VACUUM INTO")).length, 1);
      assert.equal(log6.filter((l) => l.startsWith("zstd ")).length, 1);

      const verifyClone6 = path.join(root, "verify-6");
      runGit(["clone", bareRepo, verifyClone6]);
      assert.ok(fs.existsSync(path.join(verifyClone6, "agent-memory", "archive.sqlite.zst")));

      // --- Run 7: Failed push does not update fingerprint; subsequent retry still pushes ---
      fs.writeFileSync(path.join(dataDir, "RECENT.md"), "# Recent v3 (after failed push)\n");
      runGit(["remote", "set-url", "--push", "origin", "/nonexistent/remote.git"], path.join(cacheDir, "repo"));
      const r7Fail = runBackup();
      assert.notEqual(r7Fail.status, 0);
      assert.match(r7Fail.stderr, /auth\/network\/remote error/);

      runGit(["remote", "set-url", "--push", "origin", `file://${bareRepo}`], path.join(cacheDir, "repo"));
      clearLog();
      const r7Retry = runBackup();
      assert.equal(r7Retry.status, 0, `run 7 retry failed: ${r7Retry.stderr}`);
      assert.match(r7Retry.stdout, /pushed to/);
      const verifyClone7 = path.join(root, "verify-7");
      runGit(["clone", bareRepo, verifyClone7]);
      assert.equal(fs.readFileSync(path.join(verifyClone7, "agent-memory", "RECENT.md"), "utf8"), "# Recent v3 (after failed push)\n");
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
