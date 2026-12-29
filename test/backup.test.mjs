import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

test("CLI restore supports compressed archive.sqlite.zst snapshots (with manifest and legacy --force), dry-run reporting, error handling, and temp cleanup", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "restore-zst-config.json");

  const listRestoreTmpDirs = () =>
    fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("agent-memory-restore-"));

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Compressed Git backup memory",
        index_md: "- [2026-12-29 | alma | alma:t1] compressed backup",
        summary: "compressed backup commit",
      }),
    });
    refreshRecentConversations(cfg);
    fs.writeFileSync(cfg.statePath, JSON.stringify({ version: "zst-v1" }), { mode: 0o600 });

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

    const expectedHead = getHeadCommit(cfg.repoDir);
    const bakRes = spawnSync(process.execPath, [cliPath, "backup", "run", "--json", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(bakRes.status, 0, bakRes.stderr);
    const localSnapDir = JSON.parse(bakRes.stdout).snapshot.path;

    // Convert the snapshot into a Home Manager Git backup layout: archive.sqlite.zst + version 1 manifest.json
    const gitBackupDir = path.join(root, "git-backup-subdir");
    fs.cpSync(localSnapDir, gitBackupDir, { recursive: true });
    const rawDbBytes = fs.readFileSync(path.join(gitBackupDir, "archive.sqlite"));
    const zstDbBytes = zlib.zstdCompressSync(rawDbBytes);
    fs.writeFileSync(path.join(gitBackupDir, "archive.sqlite.zst"), zstDbBytes, { mode: 0o600 });
    fs.rmSync(path.join(gitBackupDir, "archive.sqlite"), { force: true });

    const manifest = JSON.parse(fs.readFileSync(path.join(gitBackupDir, "manifest.json"), "utf8"));
    delete manifest.files["archive.sqlite"];
    manifest.files["archive.sqlite.zst"] = {
      sha256: crypto.createHash("sha256").update(zstDbBytes).digest("hex"),
      size: zstDbBytes.length,
    };
    manifest.sqlite = {
      present: true,
      quickCheck: "ok",
      size: zstDbBytes.length,
      compressed: true,
      file: "archive.sqlite.zst",
    };
    manifest.totalBytes = Object.values(manifest.files).reduce((sum, entry) => sum + entry.size, 0);
    fs.writeFileSync(path.join(gitBackupDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
    });

    const tmpBefore = new Set(listRestoreTmpDirs());

    // 1. Dry-run without --force reports archive.sqlite will be replaced from archive.sqlite.zst
    const dryRes = spawnSync(
      process.execPath,
      [cliPath, "restore", gitBackupDir, "--dry-run", "--no-inject", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryData = JSON.parse(dryRes.stdout);
    assert.equal(dryData.manifestVerified, true);
    assert.equal(dryData.sqliteCheck, "ok");
    assert.equal(dryData.plan.archiveSqlite.action, "replace");
    assert.equal(dryData.plan.archiveSqlite.compressed, true);
    assert.equal(dryData.plan.archiveSqlite.source, "archive.sqlite.zst");
    assert.equal(dryData.plan.archiveSqlite.size, rawDbBytes.length);
    assert.equal(dryData.plan.archiveSqlite.compressedSize, zstDbBytes.length);
    assert.match(
      formatOutput("restore", dryData, { isTTY: true, json: false }),
      /archive\.sqlite: replace \(from archive\.sqlite\.zst\)/,
    );

    // 2. Full restore from Git backup subdir succeeds without --force after wiping live DB
    fs.writeFileSync(cfg.archiveDbPath, "corrupted live sqlite bytes");
    fs.rmSync(cfg.repoDir, { recursive: true, force: true });
    const restoreRes = spawnSync(
      process.execPath,
      [cliPath, "restore", gitBackupDir, "--no-inject", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    const restoreData = JSON.parse(restoreRes.stdout);
    assert.equal(restoreData.manifestVerified, true);
    assert.equal(restoreData.sqliteCheck, "ok");
    assert.equal(restoreData.restored.archiveSqlite, true);
    assert.equal(restoreData.restored.gitHistory, true);
    assert.equal(restoreData.restored.gitHead, expectedHead);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(cfg.archiveDbPath).mode & 0o777, 0o600);
    }

    const statusAfter = spawnSync(process.execPath, [cliPath, "status", "--json", "--config", cfgPath], {
      encoding: "utf8",
    });
    assert.equal(statusAfter.status, 0, statusAfter.stderr);
    const statusJson = JSON.parse(statusAfter.stdout);
    assert.ok(statusJson.l2.local.sessionCount > 0);
    assert.equal(statusJson.gitHead, expectedHead);

    // 3. Legacy manifest-less directory with archive.sqlite.zst fails without --force and restores with --force
    const legacyDir = path.join(root, "legacy-manifestless-zst");
    fs.cpSync(gitBackupDir, legacyDir, { recursive: true });
    fs.rmSync(path.join(legacyDir, "manifest.json"), { force: true });

    const legacyNoForce = spawnSync(
      process.execPath,
      [cliPath, "restore", legacyDir, "--no-inject", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.notEqual(legacyNoForce.status, 0);
    assert.match(legacyNoForce.stderr, /missing manifest\.json/);

    fs.rmSync(cfg.archiveDbPath, { force: true });
    const legacyDry = spawnSync(
      process.execPath,
      [cliPath, "restore", legacyDir, "--force", "--dry-run", "--no-inject", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(legacyDry.status, 0, legacyDry.stderr);
    const legacyDryData = JSON.parse(legacyDry.stdout);
    assert.equal(legacyDryData.manifestVerified, false);
    assert.equal(legacyDryData.plan.archiveSqlite.action, "create");
    assert.equal(legacyDryData.plan.archiveSqlite.source, "archive.sqlite.zst");

    const legacyRestore = spawnSync(
      process.execPath,
      [cliPath, "restore", legacyDir, "--force", "--no-inject", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(legacyRestore.status, 0, legacyRestore.stderr);
    const legacyRestoreData = JSON.parse(legacyRestore.stdout);
    assert.equal(legacyRestoreData.restored.archiveSqlite, true);
    assert.ok(fs.existsSync(cfg.archiveDbPath));

    // 4. Corrupt zstd payload fails with clear decompression error
    const badZstDir = path.join(root, "bad-zst-snap");
    fs.cpSync(legacyDir, badZstDir, { recursive: true });
    fs.writeFileSync(path.join(badZstDir, "archive.sqlite.zst"), Buffer.from("not valid zstd stream"));
    const badZstRes = spawnSync(
      process.execPath,
      [cliPath, "restore", badZstDir, "--force", "--no-inject", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.notEqual(badZstRes.status, 0);
    assert.match(badZstRes.stderr, /Failed to decompress archive\.sqlite\.zst/);

    // 5. Valid zstd wrapping non-SQLite bytes fails PRAGMA quick_check
    const corruptInnerDir = path.join(root, "corrupt-inner-zst-snap");
    fs.cpSync(legacyDir, corruptInnerDir, { recursive: true });
    fs.writeFileSync(
      path.join(corruptInnerDir, "archive.sqlite.zst"),
      zlib.zstdCompressSync(Buffer.from("not a valid sqlite database")),
    );
    const corruptInnerRes = spawnSync(
      process.execPath,
      [cliPath, "restore", corruptInnerDir, "--force", "--no-inject", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.notEqual(corruptInnerRes.status, 0);
    assert.match(corruptInnerRes.stderr, /PRAGMA quick_check/);

    // 6. Unrecognized archive format (e.g. archive.sqlite.gz) fails clearly instead of silently skipping
    const unsupportedDir = path.join(root, "unsupported-archive-snap");
    fs.cpSync(legacyDir, unsupportedDir, { recursive: true });
    fs.rmSync(path.join(unsupportedDir, "archive.sqlite.zst"), { force: true });
    fs.writeFileSync(path.join(unsupportedDir, "archive.sqlite.gz"), Buffer.from("fake gz archive"));
    const unsupportedRes = spawnSync(
      process.execPath,
      [cliPath, "restore", unsupportedDir, "--force", "--no-inject", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.notEqual(unsupportedRes.status, 0);
    assert.match(unsupportedRes.stderr, /Unsupported SQLite archive format.*archive\.sqlite\.gz/);

    // 7. No temporary decompression directories leaked in os.tmpdir()
    const leaked = listRestoreTmpDirs().filter((name) => !tmpBefore.has(name));
    assert.deepEqual(leaked, [], `Unexpected leftover restore temp dirs: ${leaked.join(", ")}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
