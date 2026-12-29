import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { formatOutput } from "../bin/agent-memory.mjs";
import { restoreBackup, runBackup, sha256File, verifySqliteIntegrity } from "../src/backup.mjs";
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

    // No orphaned staged archive temporary files left behind after lock failures
    const leftovers = fs
      .readdirSync(path.dirname(cfg.archiveDbPath))
      .filter((name) => name.startsWith(`${path.basename(cfg.archiveDbPath)}.tmp.`));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sha256File streams empty, multi-MiB, and >2 GiB sparse files with exact digests and sizes", () => {
  const { root } = makeFixture();
  try {
    // 1. Empty file
    const emptyPath = path.join(root, "empty.bin");
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    const emptyHash = sha256File(emptyPath);
    assert.equal(emptyHash.size, 0);
    assert.equal(emptyHash.sha256, crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex"));

    // 2. Multi-MiB file crossing many 64 KiB chunk boundaries (with trailing partial chunk)
    const multiPath = path.join(root, "multi.bin");
    const multiBuf = Buffer.alloc(3 * 1024 * 1024 + 12345);
    for (let i = 0; i < multiBuf.length; i += 4096) {
      multiBuf[i] = (i / 4096) & 0xff;
    }
    fs.writeFileSync(multiPath, multiBuf);
    const multiHash = sha256File(multiPath);
    assert.equal(multiHash.size, multiBuf.length);
    assert.equal(multiHash.sha256, crypto.createHash("sha256").update(multiBuf).digest("hex"));

    // 3. >2 GiB sparse file (exceeds fs.readFileSync 2 GiB buffer limit)
    const largeSize = 2 * 1024 * 1024 * 1024 + 65536;
    const largePath = path.join(root, "sparse-over-2gib.bin");
    const fd = fs.openSync(largePath, "w");
    try {
      fs.ftruncateSync(fd, largeSize);
    } finally {
      fs.closeSync(fd);
    }
    const largeHash = sha256File(largePath);
    assert.equal(largeHash.size, largeSize);
    assert.match(largeHash.sha256, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restoreBackup runs verifySqliteIntegrity once outside locks, supports --force staging, rejects corrupted/truncated staged copies, and leaves no temp files", async () => {
  const { root, cfg } = makeFixture();
  try {
    collectAll(cfg);
    const backup = runBackup(cfg);
    const snapDir = backup.snapshot.path;
    const expectedArchiveDigest = sha256File(path.join(snapDir, "archive.sqlite"));

    // 1. Normal restore calls verifySqliteIntegrity exactly once and never while locks are held
    const verifyCalls = [];
    const res = await restoreBackup(cfg, snapDir, {
      noInject: true,
      verifySqlite: (dbPath) => {
        verifyCalls.push({
          dbPath,
          dreamLockHeld: fs.existsSync(cfg.dreamLockPath),
          mainLockHeld: fs.existsSync(cfg.lockPath),
        });
        return verifySqliteIntegrity(dbPath);
      },
    });
    assert.equal(res.restored.archiveSqlite, true);
    assert.equal(verifyCalls.length, 1, "verifySqliteIntegrity should run exactly once");
    assert.equal(verifyCalls[0].dreamLockHeld, false, "dream.lock must not be held during verifySqliteIntegrity");
    assert.equal(verifyCalls[0].mainLockHeld, false, "agent-memory.lock must not be held during verifySqliteIntegrity");
    assert.deepEqual(sha256File(cfg.archiveDbPath), expectedArchiveDigest);

    // 2. --dry-run is strictly read-only and creates no directories or staged files
    const freshDataDir = path.join(root, "fresh-dry-run-data");
    const freshCfg = {
      ...cfg,
      dataDir: freshDataDir,
      archiveDbPath: path.join(freshDataDir, "archive.sqlite"),
      repoDir: path.join(freshDataDir, "memory"),
      memoryMdPath: path.join(freshDataDir, "memory", "MEMORY.md"),
      indexMdPath: path.join(freshDataDir, "memory", "INDEX.md"),
      recentMdPath: path.join(freshDataDir, "RECENT.md"),
      statePath: path.join(freshDataDir, "state.json"),
      lockPath: path.join(freshDataDir, "agent-memory.lock"),
      dreamLockPath: path.join(freshDataDir, "dream.lock"),
    };
    const dryRes = await restoreBackup(freshCfg, snapDir, { dryRun: true, noInject: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(fs.existsSync(freshDataDir), false, "--dry-run must not create target directories or staged files");

    // 3. Corrupted staged copy is rejected before replacing live archive.sqlite and leaves no orphaned temp files
    const sentinelBytes = Buffer.from("live-archive-sentinel-before-failed-restore");
    fs.writeFileSync(cfg.archiveDbPath, sentinelBytes, { mode: 0o600 });
    await assert.rejects(
      () =>
        restoreBackup(cfg, snapDir, {
          noInject: true,
          stageCopy: (_srcPath, destPath) => {
            const corrupted = Buffer.from("corrupted staged bytes");
            fs.writeFileSync(destPath, corrupted, { mode: 0o600 });
            return {
              sha256: crypto.createHash("sha256").update(corrupted).digest("hex"),
              size: corrupted.length,
            };
          },
        }),
      /Staged archive\.sqlite verification failed/,
    );
    assert.equal(fs.readFileSync(cfg.archiveDbPath).equals(sentinelBytes), true, "live archive.sqlite must remain untouched");
    const leftoversAfterCorrupt = fs
      .readdirSync(path.dirname(cfg.archiveDbPath))
      .filter((name) => name.startsWith(`${path.basename(cfg.archiveDbPath)}.tmp.`));
    assert.deepEqual(leftoversAfterCorrupt, [], "corrupted staged file must be cleaned up");

    // 4. Truncated staged copy is rejected before replacing live archive.sqlite and leaves no orphaned temp files
    await assert.rejects(
      () =>
        restoreBackup(cfg, snapDir, {
          noInject: true,
          stageCopy: (srcPath, destPath) => {
            const truncated = fs.readFileSync(srcPath).subarray(0, 128);
            fs.writeFileSync(destPath, truncated, { mode: 0o600 });
            return {
              sha256: crypto.createHash("sha256").update(truncated).digest("hex"),
              size: truncated.length,
            };
          },
        }),
      /Staged archive\.sqlite verification failed/,
    );
    assert.equal(fs.readFileSync(cfg.archiveDbPath).equals(sentinelBytes), true, "live archive.sqlite must remain untouched");
    const leftoversAfterTruncate = fs
      .readdirSync(path.dirname(cfg.archiveDbPath))
      .filter((name) => name.startsWith(`${path.basename(cfg.archiveDbPath)}.tmp.`));
    assert.deepEqual(leftoversAfterTruncate, [], "truncated staged file must be cleaned up");

    // 5. --force restore without manifest.json computes Phase 1 archive digest and verifies staged copy
    const manifestlessDir = path.join(root, "manifestless-snap");
    fs.cpSync(snapDir, manifestlessDir, { recursive: true });
    fs.rmSync(path.join(manifestlessDir, "manifest.json"), { force: true });
    const forceRes = await restoreBackup(cfg, manifestlessDir, { force: true, noInject: true });
    assert.equal(forceRes.manifestVerified, false);
    assert.equal(forceRes.restored.archiveSqlite, true);
    assert.deepEqual(sha256File(cfg.archiveDbPath), expectedArchiveDigest);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
