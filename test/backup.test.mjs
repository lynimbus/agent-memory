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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "pkgs/agent-memory-backup/agent-memory-backup.sh enforces owner-only permissions under umask 0022 and tightens pre-existing 0755 cache dirs",
  {
    skip:
      process.platform === "win32" ||
      !fs.existsSync(path.resolve("pkgs/agent-memory-backup/agent-memory-backup.sh")) ||
      spawnSync("flock", ["--version"]).status !== 0,
  },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-backup-perms-"));
    const scriptPath = path.resolve("pkgs/agent-memory-backup/agent-memory-backup.sh");
    const bareRepo = path.join(root, "remote.git");
    const seedClone = path.join(root, "seed");
    const dataDir = path.join(root, "data");
    const cacheDir = path.join(root, "cache");
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "test-runner",
      GIT_AUTHOR_EMAIL: "test-runner@local",
      GIT_COMMITTER_NAME: "test-runner",
      GIT_COMMITTER_EMAIL: "test-runner@local",
    };

    try {
      // Seed a bare git repository on branch main
      let res = spawnSync("git", ["init", "--bare", "-b", "main", bareRepo], { encoding: "utf8", env: gitEnv });
      assert.equal(res.status, 0, res.stderr);
      res = spawnSync("git", ["clone", bareRepo, seedClone], { encoding: "utf8", env: gitEnv });
      assert.equal(res.status, 0, res.stderr);
      fs.writeFileSync(path.join(seedClone, "README.md"), "# Backup repo\n", { mode: 0o600 });
      res = spawnSync("git", ["-C", seedClone, "add", "README.md"], { encoding: "utf8", env: gitEnv });
      assert.equal(res.status, 0, res.stderr);
      res = spawnSync("git", ["-C", seedClone, "commit", "-m", "init"], { encoding: "utf8", env: gitEnv });
      assert.equal(res.status, 0, res.stderr);
      res = spawnSync("git", ["-C", seedClone, "push", "origin", "main"], { encoding: "utf8", env: gitEnv });
      assert.equal(res.status, 0, res.stderr);

      // Seed mode 0o600 source files in dataDir
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dataDir, 0o700);
      fs.writeFileSync(path.join(dataDir, "RECENT.md"), "# Recent private memory\n", { mode: 0o600 });
      fs.chmodSync(path.join(dataDir, "RECENT.md"), 0o600);
      fs.writeFileSync(path.join(dataDir, "state.json"), '{"ok":true}\n', { mode: 0o600 });
      fs.chmodSync(path.join(dataDir, "state.json"), 0o600);

      const backupEnv = {
        ...gitEnv,
        AGENT_MEMORY_DATA_DIR: dataDir,
        AGENT_MEMORY_BACKUP_CACHE: cacheDir,
        AGENT_MEMORY_BACKUP_REPO: `file://${bareRepo}`,
        AGENT_MEMORY_BACKUP_BRANCH: "main",
        AGENT_MEMORY_BACKUP_SUBDIR: "agent-memory",
        AGENT_MEMORY_BACKUP_RETRY_DELAY: "0",
      };

      // 1. Fresh run under permissive umask 0022
      res = spawnSync("bash", ["-c", 'umask 0022 && exec bash "$1"', "_", scriptPath], {
        encoding: "utf8",
        env: backupEnv,
      });
      assert.equal(res.status, 0, `backup script failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);

      const repoDir = path.join(cacheDir, "repo");
      const lockFile = path.join(cacheDir, "lock");
      const gitDir = path.join(repoDir, ".git");
      const shaRes = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD:agent-memory/RECENT.md"], {
        encoding: "utf8",
        env: gitEnv,
      });
      assert.equal(shaRes.status, 0, shaRes.stderr);
      const blobSha = shaRes.stdout.trim();
      assert.match(blobSha, /^[0-9a-f]{40}$/);
      const blobPath = path.join(gitDir, "objects", blobSha.slice(0, 2), blobSha.slice(2));

      for (const targetPath of [cacheDir, lockFile, repoDir, gitDir, blobPath]) {
        const mode = fs.statSync(targetPath).mode & 0o777;
        assert.equal(mode & 0o077, 0, `${targetPath} should have no group/other bits, got 0o${mode.toString(8)}`);
      }
      assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(repoDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(lockFile).mode & 0o777, 0o600);

      // 2. Pre-existing 0o755 cache/repo directories are remediated to 0o700 on the next run
      fs.chmodSync(cacheDir, 0o755);
      fs.chmodSync(repoDir, 0o755);
      res = spawnSync("bash", ["-c", 'umask 0022 && exec bash "$1"', "_", scriptPath], {
        encoding: "utf8",
        env: backupEnv,
      });
      assert.equal(res.status, 0, `second backup run failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
      assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700, "pre-existing CACHE_DIR should be hardened to 0o700");
      assert.equal(fs.statSync(repoDir).mode & 0o777, 0o700, "pre-existing REPO_DIR should be hardened to 0o700");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("CLI backup run aborts cleanly when agent-memory.lock or dream.lock is held by a live process", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "backup-lock-config.json");
  const backupsDir = path.join(cfg.dataDir, "backups");

  try {
    collectAll(cfg);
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

    // 1. Hold agent-memory.lock with current live PID
    fs.writeFileSync(cfg.lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
    const res1 = spawnSync(process.execPath, [cliPath, "backup", "run", "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(res1.status, 0);
    assert.match(res1.stderr, new RegExp(`lock is held by PID ${process.pid}`));
    assert.equal(fs.existsSync(backupsDir), false, "locked backup run must not create snapshot directory");
    fs.rmSync(cfg.lockPath, { force: true });

    // 2. Hold dream.lock with current live PID
    fs.writeFileSync(cfg.dreamLockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
    const res2 = spawnSync(process.execPath, [cliPath, "backup", "run", "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(res2.status, 0);
    assert.match(res2.stderr, new RegExp(`lock is held by PID ${process.pid}`));
    assert.equal(fs.existsSync(backupsDir), false, "dream-locked backup run must not create snapshot directory");
    fs.rmSync(cfg.dreamLockPath, { force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI restore --force allows manifest-less snapshots without creating missing auto targets in dry-run or live mode", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "restore-force-auto-config.json");
  const missingPiDir = path.join(root, "uninstalled-pi");
  const missingPiFile = path.join(missingPiDir, "AGENTS.md");

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Legacy manifest-less memory",
        index_md: "- [2026-12-23 | alma | alma:t1] legacy",
        summary: "legacy commit",
      }),
    });
    fs.writeFileSync(cfg.statePath, JSON.stringify({ marker: "legacy" }), { mode: 0o600 });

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
          pi: { enable: "auto", dir: missingPiDir, agentsFile: missingPiFile },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    const bakRes = spawnSync(process.execPath, [cliPath, "backup", "run", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(bakRes.status, 0, bakRes.stderr);
    const snapDir = JSON.parse(bakRes.stdout).snapshot.path;

    // Create a manifest-less copy of the snapshot
    const legacyDir = path.join(root, "manifestless-snap");
    fs.cpSync(snapDir, legacyDir, { recursive: true });
    fs.rmSync(path.join(legacyDir, "manifest.json"), { force: true });

    // Mutate live memory after backup
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Overwritten live memory\n", { mode: 0o600 });

    // Without --force, manifest-less snapshot is rejected
    const noForceRes = spawnSync(process.execPath, [cliPath, "restore", legacyDir, "--config", cfgPath], { encoding: "utf8" });
    assert.notEqual(noForceRes.status, 0);
    assert.match(noForceRes.stderr, /missing manifest\.json/i);

    // Dry-run with --force succeeds, skips missing auto target, and does not create directory
    const dryRes = spawnSync(process.execPath, [cliPath, "restore", legacyDir, "--dry-run", "--force", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryData = JSON.parse(dryRes.stdout);
    assert.equal(dryData.dryRun, true);
    assert.equal(dryData.manifestVerified, false);
    assert.equal(dryData.inject.results.pi.skipped, true);
    assert.equal(fs.existsSync(missingPiDir), false, "dry-run --force must not create missing auto target directory");

    // Live restore with --force restores memory files, skips same auto target, and does not create directory
    const liveRes = spawnSync(process.execPath, [cliPath, "restore", legacyDir, "--force", "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(liveRes.status, 0, liveRes.stderr);
    const liveData = JSON.parse(liveRes.stdout);
    assert.equal(liveData.dryRun, false);
    assert.equal(liveData.manifestVerified, false);
    assert.equal(liveData.inject.results.pi.skipped, true);
    assert.equal(liveData.inject.results.pi.reason, dryData.inject.results.pi.reason);
    assert.equal(fs.existsSync(missingPiDir), false, "live restore --force must not create missing auto target directory");
    assert.match(fs.readFileSync(cfg.memoryMdPath, "utf8"), /Legacy manifest-less memory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI restore --out resolves latest and snapshot IDs from custom backup directory and stores pre-restore copies there", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "restore-out-config.json");
  const customOut = path.join(root, "custom-backups");

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Custom dir v1 memory",
        index_md: "- [2026-12-22 | alma | alma:t1] custom v1",
        summary: "custom v1",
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

    const bak1 = spawnSync(process.execPath, [cliPath, "backup", "run", "--out", customOut, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(bak1.status, 0, bak1.stderr);
    const snap1Id = JSON.parse(bak1.stdout).snapshot.snapshotId;

    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Custom dir v2 memory",
        index_md: "- [2026-12-23 | alma | alma:t1] custom v2",
        summary: "custom v2",
      }),
    });
    const bak2 = spawnSync(process.execPath, [cliPath, "backup", "run", "--out", customOut, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(bak2.status, 0, bak2.stderr);
    const snap2Id = JSON.parse(bak2.stdout).snapshot.snapshotId;

    // Overwrite live MEMORY.md
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Diverged live memory\n", { mode: 0o600 });

    // 1. restore latest --out <customOut> resolves snap2 and saves -pre-restore inside <customOut>
    const latestRes = spawnSync(process.execPath, [cliPath, "restore", "latest", "--out", customOut, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(latestRes.status, 0, latestRes.stderr);
    const latestData = JSON.parse(latestRes.stdout);
    assert.equal(latestData.snapshotId, snap2Id);
    assert.equal(path.dirname(latestData.preRestore.path), customOut);
    assert.equal(fs.existsSync(path.join(cfg.dataDir, "backups")), false, "default backups dir should remain unused when --out is given");
    assert.match(fs.readFileSync(cfg.memoryMdPath, "utf8"), /Custom dir v2 memory/);

    // 2. restore <snap1Id> --out <customOut> resolves snap1 and saves -pre-restore inside <customOut>
    const byIdRes = spawnSync(process.execPath, [cliPath, "restore", snap1Id, "--out", customOut, "--json", "--config", cfgPath], { encoding: "utf8" });
    assert.equal(byIdRes.status, 0, byIdRes.stderr);
    const byIdData = JSON.parse(byIdRes.stdout);
    assert.equal(byIdData.snapshotId, snap1Id);
    assert.equal(path.dirname(byIdData.preRestore.path), customOut);
    assert.match(fs.readFileSync(cfg.memoryMdPath, "utf8"), /Custom dir v1 memory/);

    // 3. restore --help documents --out and scoped --force description
    const helpRes = spawnSync(process.execPath, [cliPath, "restore", "--help"], { encoding: "utf8" });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--out <dir>/);
    assert.match(helpRes.stdout, /manifest-less backup directory only/i);
    assert.doesNotMatch(helpRes.stdout, /Force target refresh/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("restoreBackup rejects symlinks in snapshots (RECENT.md, memory/, manifest.json) and Git bundles, while allowing a symlinked parent of snapshotDir", async () => {
  const { root, cfg } = makeFixture();

  const sha256Meta = (filePath) => {
    const buf = fs.readFileSync(filePath);
    return {
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
      size: buf.length,
    };
  };

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Safe baseline memory",
        index_md: "- [2026-12-23 | alma | alma:t1] baseline",
        summary: "baseline commit",
      }),
    });
    refreshRecentConversations(cfg);
    fs.writeFileSync(cfg.statePath, JSON.stringify({ ok: true }), { mode: 0o600 });

    const baselineMemory = fs.readFileSync(cfg.memoryMdPath, "utf8");
    const baselineRecent = fs.readFileSync(cfg.recentMdPath, "utf8");
    const backup = await runBackup(cfg);
    const validSnapDir = backup.snapshot.path;

    const canaryOutside = path.join(root, "outside-canary.txt");
    fs.writeFileSync(canaryOutside, "CANARY_OUTSIDE_SNAPSHOT_SECRET\n", { mode: 0o600 });

    // 1a. Symlinked RECENT.md WITH manifest.json (even with matching checksum)
    const snapSymlinkWithManifest = path.join(root, "snap-symlink-with-manifest");
    fs.mkdirSync(snapSymlinkWithManifest, { recursive: true });
    fs.symlinkSync(canaryOutside, path.join(snapSymlinkWithManifest, "RECENT.md"));
    fs.writeFileSync(
      path.join(snapSymlinkWithManifest, "manifest.json"),
      JSON.stringify({
        version: 1,
        snapshotId: "snap-symlink-with-manifest",
        createdAt: new Date().toISOString(),
        files: { "RECENT.md": sha256Meta(canaryOutside) },
      }),
    );
    await assert.rejects(
      () => restoreBackup(cfg, snapSymlinkWithManifest, { noInject: true }),
      /Refusing symlink in backup snapshot/,
    );
    assert.equal(fs.readFileSync(cfg.recentMdPath, "utf8"), baselineRecent);

    // 1b. Symlinked RECENT.md WITHOUT manifest.json (--force)
    const snapSymlinkNoManifest = path.join(root, "snap-symlink-no-manifest");
    fs.mkdirSync(snapSymlinkNoManifest, { recursive: true });
    fs.symlinkSync(canaryOutside, path.join(snapSymlinkNoManifest, "RECENT.md"));
    await assert.rejects(
      () => restoreBackup(cfg, snapSymlinkNoManifest, { force: true, noInject: true }),
      /Refusing symlink in backup snapshot/,
    );
    assert.equal(fs.readFileSync(cfg.recentMdPath, "utf8"), baselineRecent);

    // 2. Symlinked memory/ directory (with and without manifest.json)
    const outsideMemoryDir = path.join(root, "outside-memory-dir");
    fs.mkdirSync(outsideMemoryDir, { recursive: true });
    fs.writeFileSync(path.join(outsideMemoryDir, "MEMORY.md"), "CANARY_OUTSIDE_MEMORY\n");
    const snapSymlinkMemDir = path.join(root, "snap-symlink-memory-dir");
    fs.mkdirSync(snapSymlinkMemDir, { recursive: true });
    fs.symlinkSync(outsideMemoryDir, path.join(snapSymlinkMemDir, "memory"));
    await assert.rejects(
      () => restoreBackup(cfg, snapSymlinkMemDir, { force: true, noInject: true }),
      /Refusing symlink in backup snapshot/,
    );
    fs.writeFileSync(
      path.join(snapSymlinkMemDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        snapshotId: "snap-symlink-memory-dir",
        createdAt: new Date().toISOString(),
        files: { "memory/MEMORY.md": sha256Meta(path.join(outsideMemoryDir, "MEMORY.md")) },
      }),
    );
    await assert.rejects(
      () => restoreBackup(cfg, snapSymlinkMemDir, { noInject: true }),
      /Refusing symlink in backup snapshot/,
    );
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8"), baselineMemory);

    // 3. Symlinked manifest.json
    const snapSymlinkManifest = path.join(root, "snap-symlink-manifest");
    fs.mkdirSync(snapSymlinkManifest, { recursive: true });
    fs.symlinkSync(path.join(validSnapDir, "manifest.json"), path.join(snapSymlinkManifest, "manifest.json"));
    await assert.rejects(
      () => restoreBackup(cfg, snapSymlinkManifest, { noInject: true }),
      /Refusing symlink in backup snapshot/,
    );

    // 4. Git bundle containing a committed 120000 symlink for MEMORY.md
    const srcRepo = path.join(root, "symlink-src-repo");
    fs.mkdirSync(srcRepo, { recursive: true });
    const runGit = (args) => {
      const r = spawnSync("git", ["-C", srcRepo, ...args], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    runGit(["init", "-q"]);
    runGit(["config", "user.name", "test"]);
    runGit(["config", "user.email", "test@local"]);
    fs.symlinkSync(canaryOutside, path.join(srcRepo, "MEMORY.md"));
    runGit(["add", "MEMORY.md"]);
    runGit(["commit", "-q", "-m", "commit symlink"]);

    const snapBundle = path.join(root, "snap-bundle-symlink");
    fs.mkdirSync(snapBundle, { recursive: true });
    const bundlePath = path.join(snapBundle, "memory.bundle");
    runGit(["bundle", "create", bundlePath, "HEAD"]);
    fs.writeFileSync(
      path.join(snapBundle, "manifest.json"),
      JSON.stringify({
        version: 1,
        snapshotId: "snap-bundle-symlink",
        createdAt: new Date().toISOString(),
        files: { "memory.bundle": sha256Meta(bundlePath) },
      }),
    );

    await assert.rejects(
      () => restoreBackup(cfg, snapBundle, { noInject: true }),
      /Refusing symlink entry in restored Git bundle/,
    );
    assert.equal(fs.lstatSync(cfg.memoryMdPath).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(cfg.memoryMdPath, "utf8"), baselineMemory);
    const leftoverStages = fs.readdirSync(cfg.dataDir).filter((name) => name.startsWith(".memory-restore-"));
    assert.deepEqual(leftoverStages, [], "failed bundle restore must clean up staging directory");

    // 5. Valid snapshot accessed through a symlinked parent directory still succeeds
    const symlinkParent = path.join(root, "linked-backups-parent");
    fs.symlinkSync(path.dirname(validSnapDir), symlinkParent);
    const viaSymlinkParent = path.join(symlinkParent, path.basename(validSnapDir));
    const okRes = await restoreBackup(cfg, viaSymlinkParent, { noInject: true });
    assert.equal(okRes.restored.archiveSqlite, true);
    assert.equal(okRes.restored.gitHistory, true);
    assert.equal(fs.lstatSync(cfg.memoryMdPath).isSymbolicLink(), false);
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
    const backup = await runBackup(cfg);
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

test("CLI restore completes backup restoration, omits 'Targets refreshed.' in TTY output, logs to stderr, and exits 1 when target refresh fails", async () => {
  const { root, cfg } = makeFixture();
  const cliPath = path.resolve("bin/agent-memory.mjs");
  const cfgPath = path.join(root, "restore-target-err-config.json");
  const almaDir = cfg.targets.alma.dir;
  const almaMemoryPath = cfg.targets.alma.memoryFile;
  const piDir = cfg.targets.pi.dir;
  const piAgentsPath = cfg.targets.pi.agentsFile;

  try {
    collectAll(cfg);
    await runDreaming(cfg, {
      callApi: async () => ({
        memory_md: "## Profile\n- Restored snapshot memory",
        index_md: "- [2026-12-23 | alma | alma:t1] restored",
        summary: "snapshot commit",
      }),
    });

    fs.mkdirSync(almaDir, { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });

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
          alma: { enable: true, dir: almaDir, memoryFile: almaMemoryPath },
          pi: { enable: true, dir: piDir, agentsFile: piAgentsPath },
          antigravity: { enable: false },
          claude: { enable: false },
          codex: { enable: false },
          cursor: { enable: false },
        },
      }),
    );

    const bakRes = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "backup", "run", "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(bakRes.status, 0, bakRes.stderr);
    const snapDir = JSON.parse(bakRes.stdout).snapshot.path;

    // Overwrite live MEMORY.md to verify restore completes even when target refresh fails
    fs.writeFileSync(cfg.memoryMdPath, "## Profile\n- Corrupted live state\n", { mode: 0o600 });

    // Point almaMemoryPath to a directory so target refresh fails deterministically
    fs.rmSync(almaMemoryPath, { recursive: true, force: true });
    fs.mkdirSync(almaMemoryPath, { recursive: true });

    const restoreErrRes = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "restore", snapDir, "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(restoreErrRes.status, 1);
    assert.ok(
      restoreErrRes.stderr.includes(almaMemoryPath),
      `expected stderr to include ${almaMemoryPath}, got: ${restoreErrRes.stderr}`,
    );

    // Primary restore mutation must succeed despite target refresh failure
    assert.match(fs.readFileSync(cfg.memoryMdPath, "utf8"), /Restored snapshot memory/);
    assert.match(fs.readFileSync(piAgentsPath, "utf8"), /Restored snapshot memory/);

    const restoreErrJson = JSON.parse(restoreErrRes.stdout);
    assert.ok(restoreErrJson.inject.results.alma.error);

    const errTty = formatOutput("restore", restoreErrJson, { isTTY: true });
    assert.match(errTty, /^Restore complete/m);
    assert.doesNotMatch(errTty, /  Targets refreshed\./);
    assert.match(errTty, /  Target refresh errors:/);
    assert.ok(errTty.includes(almaMemoryPath));
    assert.ok(errTty.includes(restoreErrJson.inject.results.alma.error));

    // Clean restore exits 0 and prints "  Targets refreshed."
    fs.rmSync(almaMemoryPath, { recursive: true, force: true });
    const cleanRestoreRes = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath, "restore", snapDir, "--json", "--config", cfgPath],
      { encoding: "utf8" },
    );
    assert.equal(cleanRestoreRes.status, 0, cleanRestoreRes.stderr);
    const cleanTty = formatOutput("restore", JSON.parse(cleanRestoreRes.stdout), { isTTY: true });
    assert.match(cleanTty, /  Targets refreshed\./);
    assert.doesNotMatch(cleanTty, /Target refresh errors:/);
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

const findBinOnPath = (cmd) => {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, cmd);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
};
const backupScriptPath = path.resolve("pkgs/agent-memory-backup/agent-memory-backup.sh");
const canRunBackupScriptTest =
  process.platform !== "win32" &&
  fs.existsSync(backupScriptPath) &&
  ["bash", "git", "rsync", "flock", "jq", "sqlite3", "zstd"].every((cmd) => Boolean(findBinOnPath(cmd)));

test("agent-memory-backup.sh uses single-pass VACUUM INTO for WAL rows and skips unchanged/unaffected artifacts via scoped fingerprint gate", { skip: !canRunBackupScriptTest }, () => {
  const scriptPath = backupScriptPath;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-backup-sh-"));

  const which = findBinOnPath;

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

const canRunBackupCliParityTest =
  process.platform !== "win32" &&
  fs.existsSync(backupScriptPath) &&
  ["bash", "git", "rsync", "flock", "jq", "sqlite3"].every((cmd) => Boolean(findBinOnPath(cmd))) &&
  (Boolean(findBinOnPath("zstd")) || typeof zlib.zstdDecompressSync === "function");

test("agent-memory-backup.sh supports CLI parity (--help/--status/--dry-run/--config/--ref), empty-branch bootstrap, URL redaction, verify, and restore", { skip: !canRunBackupCliParityTest }, () => {
  const scriptPath = backupScriptPath;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-backup-parity-"));

  try {
    const realGit = findBinOnPath("git");
    const realZstd = findBinOnPath("zstd");
    const shimDir = path.join(root, "bin");
    fs.mkdirSync(shimDir, { recursive: true });

    if (!realZstd) {
      fs.writeFileSync(
        path.join(shimDir, "zstd"),
        `#!${process.execPath}
import fs from "node:fs";
import zlib from "node:zlib";
const args = process.argv.slice(2);
let decompress = false;
let outPath = null;
let inPath = null;
let afterDash = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (afterDash) {
    inPath = a;
  } else if (a === "--") {
    afterDash = true;
  } else if (a === "-d") {
    decompress = true;
  } else if (a === "-o") {
    outPath = args[++i];
  } else if (!a.startsWith("-")) {
    inPath = a;
  }
}
const input = fs.readFileSync(inPath);
const output = decompress ? zlib.zstdDecompressSync(input) : zlib.zstdCompressSync(input);
fs.writeFileSync(outPath, output);
`,
        { mode: 0o755 },
      );
    }

    const fakeHome = path.join(root, "home");
    const emptyBareRepo = path.join(root, "empty-backup.git");
    const dataDir = path.join(root, "data");
    const cacheDir = path.join(root, "cache");
    const configEnvPath = path.join(root, "backup.env");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(dataDir, "memory"), { recursive: true });

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${shimDir}:${process.env.PATH || ""}`,
      AGENT_MEMORY_BACKUP_RETRY_DELAY: "0",
    };
    delete baseEnv.AGENT_MEMORY_DATA_DIR;
    delete baseEnv.AGENT_MEMORY_BACKUP_CACHE;
    delete baseEnv.AGENT_MEMORY_BACKUP_REPO;
    delete baseEnv.AGENT_MEMORY_BACKUP_BRANCH;
    delete baseEnv.AGENT_MEMORY_BACKUP_SUBDIR;
    delete baseEnv.AGENT_MEMORY_BACKUP_CONFIG;

    const runGit = (args, cwd) => {
      const r = spawnSync(realGit, args, { cwd, env: baseEnv, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    const runScript = (args, extraEnv = {}) =>
      spawnSync("bash", [scriptPath, ...args], {
        env: { ...baseEnv, ...extraEnv },
        encoding: "utf8",
      });

    runGit(["config", "--global", "user.name", "parity-tester"]);
    runGit(["config", "--global", "user.email", "parity-tester@local"]);
    runGit(["config", "--global", "init.defaultBranch", "main"]);

    // Seed empty bare repository (no branches yet)
    runGit(["init", "--bare", emptyBareRepo]);

    // Seed DATA_DIR with SQLite DB, memory/.git (2 commits), RECENT.md, state.json
    fs.writeFileSync(path.join(dataDir, "memory", "MEMORY.md"), "# Memory v1\n");
    fs.writeFileSync(path.join(dataDir, "memory", "INDEX.md"), "- [v1] entry\n");
    runGit(["init"], path.join(dataDir, "memory"));
    runGit(["add", "MEMORY.md", "INDEX.md"], path.join(dataDir, "memory"));
    runGit(["commit", "-m", "memory v1"], path.join(dataDir, "memory"));
    fs.writeFileSync(path.join(dataDir, "RECENT.md"), "# Recent v1\n");
    fs.writeFileSync(path.join(dataDir, "state.json"), '{"version":1}\n');

    const db = new DatabaseSync(path.join(dataDir, "archive.sqlite"));
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES (1, 'snap-v1');");
    db.close();

    // Write config.env file
    fs.writeFileSync(
      configEnvPath,
      [
        "# Comment line",
        `AGENT_MEMORY_BACKUP_REPO="file://${emptyBareRepo}"`,
        "AGENT_MEMORY_BACKUP_BRANCH=main",
        "AGENT_MEMORY_BACKUP_SUBDIR='agent-memory'",
        `AGENT_MEMORY_DATA_DIR=${dataDir}`,
        `AGENT_MEMORY_BACKUP_CACHE=${cacheDir}`,
      ].join("\n") + "\n",
    );

    // 1. --help exits 0 without touching repo
    const helpRes = runScript(["--help"]);
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage: agent-memory-backup/);
    assert.match(helpRes.stdout, /verify/);
    assert.match(helpRes.stdout, /restore/);

    // 2. Invalid flags & option combinations exit 2 without touching repo
    for (const badArgs of [
      ["--unknown-flag"],
      ["backup", "verify"],
      ["backup", "--ref", "HEAD"],
      ["verify", "--dry-run"],
      ["--config"],
      ["--ref"],
    ]) {
      const badRes = runScript(badArgs, { AGENT_MEMORY_BACKUP_REPO: `file://${emptyBareRepo}` });
      assert.equal(badRes.status, 2, `expected exit 2 for ${badArgs.join(" ")}, got ${badRes.status}`);
    }

    // 3. --status loads --config and redacts credentials in env override
    const statusRes = runScript(["--config", configEnvPath, "--status"], {
      AGENT_MEMORY_BACKUP_REPO: "https://alice:super-secret-token@example.com/backup.git",
    });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    assert.match(statusRes.stdout, /https:\/\/<REDACTED>@example\.com\/backup\.git/);
    assert.doesNotMatch(statusRes.stdout, /super-secret-token/);

    // 4. --dry-run on empty remote branch previews bootstrap without creating refs
    const dryBootRes = runScript(["--config", configEnvPath, "--dry-run"]);
    assert.equal(dryBootRes.status, 0, dryBootRes.stderr);
    assert.match(dryBootRes.stdout, /\[dry-run\] remote branch main does not exist/);
    assert.equal(runGit(["--git-dir", emptyBareRepo, "for-each-ref"]), "");

    // 5. Empty-branch bootstrap pushes initial snapshot with manifest.json and archive.sqlite.zst
    const bootRes = runScript(["--config", configEnvPath]);
    assert.equal(bootRes.status, 0, bootRes.stderr);
    assert.match(bootRes.stdout, /pushed to/);
    const commitV1 = runGit(["--git-dir", emptyBareRepo, "rev-parse", "refs/heads/main"]);
    assert.match(commitV1, /^[0-9a-f]{40}$/);

    // 6. Push a second commit (v2) to test --ref selection on verify & restore
    fs.writeFileSync(path.join(dataDir, "memory", "MEMORY.md"), "# Memory v2\n");
    runGit(["add", "MEMORY.md"], path.join(dataDir, "memory"));
    runGit(["commit", "-m", "memory v2"], path.join(dataDir, "memory"));
    fs.writeFileSync(path.join(dataDir, "RECENT.md"), "# Recent v2\n");
    const db2 = new DatabaseSync(path.join(dataDir, "archive.sqlite"));
    db2.exec("UPDATE items SET val = 'snap-v2' WHERE id = 1;");
    db2.close();

    // --dry-run on existing branch previews changes without advancing HEAD
    const dryExisting = runScript(["--config", configEnvPath, "--dry-run"]);
    assert.equal(dryExisting.status, 0, dryExisting.stderr);
    assert.match(dryExisting.stdout, /\[dry-run\] planned changes/);
    assert.equal(runGit(["--git-dir", emptyBareRepo, "rev-parse", "refs/heads/main"]), commitV1);

    const v2Res = runScript(["--config", configEnvPath, "backup"]);
    assert.equal(v2Res.status, 0, v2Res.stderr);
    const commitV2 = runGit(["--git-dir", emptyBareRepo, "rev-parse", "refs/heads/main"]);
    assert.notEqual(commitV2, commitV1);

    // 7. verify succeeds on HEAD and on older --ref commitV1
    const verifyHead = runScript(["--config", configEnvPath, "verify"]);
    assert.equal(verifyHead.status, 0, verifyHead.stderr);
    assert.match(verifyHead.stdout, /verify ok/);

    const verifyV1 = runScript(["--config", configEnvPath, "verify", "--ref", commitV1]);
    assert.equal(verifyV1.status, 0, verifyV1.stderr);
    assert.match(verifyV1.stdout, /verify ok/);

    // 8. restore --dry-run and live restore --ref commitV1 into populated target with stale -wal/-shm
    const restoreDir = path.join(root, "restore-target");
    fs.mkdirSync(path.join(restoreDir, "memory"), { recursive: true });
    fs.writeFileSync(path.join(restoreDir, "memory", "MEMORY.md"), "# Old Local\n");
    fs.writeFileSync(path.join(restoreDir, "RECENT.md"), "# Old Recent\n");
    fs.writeFileSync(path.join(restoreDir, "archive.sqlite-wal"), "stale-wal");
    fs.writeFileSync(path.join(restoreDir, "archive.sqlite-shm"), "stale-shm");

    const dryRestore = runScript(["--config", configEnvPath, "restore", "--dry-run", "--ref", commitV1], {
      AGENT_MEMORY_DATA_DIR: restoreDir,
    });
    assert.equal(dryRestore.status, 0, dryRestore.stderr);
    assert.match(dryRestore.stdout, /\[dry-run\] planned restore/);
    assert.equal(fs.readFileSync(path.join(restoreDir, "RECENT.md"), "utf8"), "# Old Recent\n");
    assert.ok(fs.existsSync(path.join(restoreDir, "archive.sqlite-wal")));

    const liveRestore = runScript(["--config", configEnvPath, "restore", "--ref", commitV1], {
      AGENT_MEMORY_DATA_DIR: restoreDir,
    });
    assert.equal(liveRestore.status, 0, liveRestore.stderr);
    assert.match(liveRestore.stdout, /restored snapshot/);
    assert.equal(fs.existsSync(path.join(restoreDir, "archive.sqlite-wal")), false);
    assert.equal(fs.existsSync(path.join(restoreDir, "archive.sqlite-shm")), false);
    assert.equal(fs.readFileSync(path.join(restoreDir, "memory", "MEMORY.md"), "utf8"), "# Memory v1\n");
    assert.equal(fs.readFileSync(path.join(restoreDir, "RECENT.md"), "utf8"), "# Recent v1\n");
    assert.equal(fs.readFileSync(path.join(restoreDir, "state.json"), "utf8"), '{"version":1}\n');
    assert.ok(fs.existsSync(path.join(restoreDir, "memory", ".git")));

    const restoredDb = new DatabaseSync(path.join(restoreDir, "archive.sqlite"), { readOnly: true });
    try {
      assert.equal(Object.values(restoredDb.prepare("PRAGMA quick_check;").all()[0])[0], "ok");
      assert.equal(restoredDb.prepare("SELECT val FROM items WHERE id = 1").get().val, "snap-v1");
    } finally {
      restoredDb.close();
    }

    // Verify pre-restore safety copy was created with previous local files
    const preRestoreDirs = fs.readdirSync(cacheDir).filter((n) => n.startsWith("pre-restore-"));
    assert.ok(preRestoreDirs.length >= 1, "expected pre-restore safety copy directory");
    assert.equal(
      fs.readFileSync(path.join(cacheDir, preRestoreDirs[0], "RECENT.md"), "utf8"),
      "# Old Recent\n",
    );

    // 9. verify failure modes: manifest checksum mismatch, corrupt .zst, broken memory.bundle, symlink escape, plus legacy manifest-less commit
    const tamperClone = path.join(root, "tamper-clone");
    runGit(["clone", emptyBareRepo, tamperClone]);

    // 9a. Legacy manifest-less commit still passes verify
    fs.rmSync(path.join(tamperClone, "agent-memory", "manifest.json"));
    runGit(["add", "-A"], tamperClone);
    runGit(["commit", "-m", "legacy without manifest"], tamperClone);
    runGit(["push", "origin", "main"], tamperClone);
    const legacyRef = runGit(["rev-parse", "HEAD"], tamperClone);
    const verifyLegacy = runScript(["--config", configEnvPath, "verify", "--ref", legacyRef]);
    assert.equal(verifyLegacy.status, 0, verifyLegacy.stderr);

    // 9b. Manifest checksum mismatch fails verify
    runGit(["checkout", commitV2, "--", "agent-memory/manifest.json"], tamperClone);
    fs.writeFileSync(path.join(tamperClone, "agent-memory", "RECENT.md"), "# Tampered\n");
    runGit(["add", "-A"], tamperClone);
    runGit(["commit", "-m", "tamper recent"], tamperClone);
    runGit(["push", "origin", "main"], tamperClone);
    const badChecksumRef = runGit(["rev-parse", "HEAD"], tamperClone);
    const verifyBadChecksum = runScript(["--config", configEnvPath, "verify", "--ref", badChecksumRef]);
    assert.notEqual(verifyBadChecksum.status, 0);
    assert.match(verifyBadChecksum.stderr, /mismatch/);

    // 9c. Corrupted archive.sqlite.zst fails verify
    runGit(["checkout", legacyRef, "--", "agent-memory"], tamperClone);
    fs.rmSync(path.join(tamperClone, "agent-memory", "manifest.json"), { force: true });
    fs.writeFileSync(path.join(tamperClone, "agent-memory", "archive.sqlite.zst"), "not-valid-zstd-data");
    runGit(["add", "-A"], tamperClone);
    runGit(["commit", "-m", "corrupt zst"], tamperClone);
    runGit(["push", "origin", "main"], tamperClone);
    const badZstRef = runGit(["rev-parse", "HEAD"], tamperClone);
    const verifyBadZst = runScript(["--config", configEnvPath, "verify", "--ref", badZstRef]);
    assert.notEqual(verifyBadZst.status, 0);
    assert.match(verifyBadZst.stderr, /could not decompress archive\.sqlite\.zst/);

    // 9d. Broken memory.bundle fails verify
    runGit(["checkout", legacyRef, "--", "agent-memory"], tamperClone);
    fs.rmSync(path.join(tamperClone, "agent-memory", "manifest.json"), { force: true });
    fs.writeFileSync(path.join(tamperClone, "agent-memory", "memory.bundle"), "not-a-git-bundle");
    runGit(["add", "-A"], tamperClone);
    runGit(["commit", "-m", "corrupt bundle"], tamperClone);
    runGit(["push", "origin", "main"], tamperClone);
    const badBundleRef = runGit(["rev-parse", "HEAD"], tamperClone);
    const verifyBadBundle = runScript(["--config", configEnvPath, "verify", "--ref", badBundleRef]);
    assert.notEqual(verifyBadBundle.status, 0);
    assert.match(verifyBadBundle.stderr, /memory\.bundle is invalid or corrupted/);

    // 9e. Symlink committed inside agent-memory/ fails verify
    runGit(["checkout", legacyRef, "--", "agent-memory"], tamperClone);
    fs.rmSync(path.join(tamperClone, "agent-memory", "manifest.json"), { force: true });
    fs.symlinkSync("/etc/passwd", path.join(tamperClone, "agent-memory", "escape-link"));
    runGit(["add", "-A"], tamperClone);
    runGit(["commit", "-m", "symlink escape"], tamperClone);
    runGit(["push", "origin", "main"], tamperClone);
    const symlinkRef = runGit(["rev-parse", "HEAD"], tamperClone);
    const verifySymlink = runScript(["--config", configEnvPath, "verify", "--ref", symlinkRef]);
    assert.notEqual(verifySymlink.status, 0);
    assert.match(verifySymlink.stderr, /refusing symlink/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
