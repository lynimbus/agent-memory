import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { COMMAND_ORDER } from "../src/cli.mjs";
import { DEFAULT_CONFIG } from "../src/config.mjs";

test("default.nix suppresses SQLite ExperimentalWarning and modules/home-manager.nix configures auto targets, fail-fast activation, and Linux/Darwin scheduling", { skip: !fs.existsSync(path.resolve("modules/home-manager.nix")) }, () => {
  const defaultNix = fs.readFileSync(path.resolve("default.nix"), "utf8");
  const warningFlags = defaultNix.match(/--add-flags\s+"--disable-warning=ExperimentalWarning"/g) || [];
  assert.equal(warningFlags.length, 2, "both agent-memory and agent-memory-mcp wrappers must suppress ExperimentalWarning");

  const hmNix = fs.readFileSync(path.resolve("modules/home-manager.nix"), "utf8");
  assert.match(hmNix, /targetEnableType\s*=\s*lib\.types\.either\s+lib\.types\.bool\s+\(lib\.types\.enum\s+\[\s*"auto"\s*\]\);/);
  const autoDefaults = hmNix.match(/type\s*=\s*targetEnableType;\s*\n\s*default\s*=\s*"auto";/g) || [];
  assert.equal(autoDefaults.length, 3, "alma, pi, and antigravity targets must default to \"auto\"");
  assert.doesNotMatch(hmNix, />\/dev\/null\s*\|\|\s*true/);
  assert.doesNotMatch(hmNix, /DRY_RUN_CMD/, "Home Manager activation must use run helper instead of deprecated DRY_RUN_CMD");
  assert.match(
    hmNix,
    /XDG_CONFIG_HOME="\$\{config\.xdg\.configHome\}"\s+XDG_STATE_HOME="\$\{config\.xdg\.stateHome\}"\s+run --quiet "\$\{pkg\}\/bin\/agent-memory" install-targets \\\n\s+--mcp-cmd "\$\{pkg\}\/bin\/agent-memory-mcp"; then/,
    "Home Manager activation must invoke install-targets via run --quiet without >/dev/null",
  );
  assert.match(hmNix, /exit 1/);
  assert.match(hmNix, /systemd\.user\.services\s*=\s*lib\.mkIf\s+pkgs\.stdenv\.hostPlatform\.isLinux/);
  assert.match(hmNix, /systemd\.user\.timers\s*=\s*lib\.mkIf\s+pkgs\.stdenv\.hostPlatform\.isLinux/);
  assert.match(hmNix, /launchd\.agents\s*=\s*lib\.mkIf\s+pkgs\.stdenv\.hostPlatform\.isDarwin/);
  assert.match(hmNix, /agent-memory-archive\s*=\s*\{[\s\S]*?StartInterval\s*=\s*cfg\.launchd\.archiveStartInterval;[\s\S]*?Umask\s*=\s*63;/);
  assert.match(hmNix, /agent-memory-dream\s*=\s*\{[\s\S]*?StartCalendarInterval\s*=\s*cfg\.launchd\.dreamStartCalendarInterval;[\s\S]*?Umask\s*=\s*63;/);
  assert.doesNotMatch(hmNix, /AGENT_MEMORY_API_KEY\s*=/, "launchd.agents must never serialize plaintext API keys into /nix/store");
});

test("Home Manager module mirrors targets.claude, targets.codex, and targets.cursor with opt-in defaults matching DEFAULT_CONFIG", { skip: !fs.existsSync(path.resolve("modules/home-manager.nix")) }, () => {
  const hmNix = fs.readFileSync(path.resolve("modules/home-manager.nix"), "utf8");

  // Verify configJson serialization includes all three targets and their keys
  for (const needle of [
    "enable = cfg.targets.claude.enable;",
    "dir = cfg.targets.claude.dir;",
    "claudeFile = cfg.targets.claude.claudeFile;",
    "mcpConfigPath = cfg.targets.claude.mcpConfigPath;",
    "mcpServerName = cfg.targets.claude.mcpServerName;",
    "injectPrompt = cfg.targets.claude.injectPrompt;",
    "enable = cfg.targets.codex.enable;",
    "dir = cfg.targets.codex.dir;",
    "agentsFile = cfg.targets.codex.agentsFile;",
    "configPath = cfg.targets.codex.configPath;",
    "mcpServerName = cfg.targets.codex.mcpServerName;",
    "injectPrompt = cfg.targets.codex.injectPrompt;",
    "enable = cfg.targets.cursor.enable;",
    "dir = cfg.targets.cursor.dir;",
    "mcpConfigPath = cfg.targets.cursor.mcpConfigPath;",
    "mcpServerName = cfg.targets.cursor.mcpServerName;",
  ]) {
    assert.ok(hmNix.includes(needle), `modules/home-manager.nix should include: ${needle}`);
  }

  // Verify option defaults match DEFAULT_CONFIG.targets
  assert.match(hmNix, /claude\s*=\s*\{[\s\S]*?enable\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*false;/);
  assert.match(hmNix, /claudeFile\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*"~\/\.claude\/CLAUDE\.md";/);
  assert.match(hmNix, /mcpConfigPath\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*"~\/\.claude\.json";/);
  assert.match(hmNix, /codex\s*=\s*\{[\s\S]*?enable\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*false;/);
  assert.match(hmNix, /agentsFile\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*"~\/\.codex\/AGENTS\.md";/);
  assert.match(hmNix, /configPath\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*"~\/\.codex\/config\.toml";/);
  assert.match(hmNix, /cursor\s*=\s*\{[\s\S]*?enable\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*false;/);
  assert.match(hmNix, /mcpConfigPath\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*"~\/\.cursor\/mcp\.json";/);
});

test("pkgs/agent-memory-backup/agent-memory-backup.sh exports memory.bundle and modules/home-manager.nix defines macOS launchd backup agent", { skip: !fs.existsSync(path.resolve("modules/home-manager.nix")) }, () => {
  const backupSh = fs.readFileSync(path.resolve("pkgs/agent-memory-backup/agent-memory-backup.sh"), "utf8");
  assert.match(backupSh, /^umask 077$/m);
  assert.match(backupSh, /chmod 700 "\$CACHE_DIR"/);
  assert.match(backupSh, /chmod 700 "\$REPO_DIR"/);
  assert.match(backupSh, /git -C "\$DATA_DIR\/memory" bundle create "\$tmp_bundle" HEAD --all/);
  assert.match(backupSh, /mv -f "\$tmp_bundle" "\$DEST\/memory\.bundle"/);
  assert.match(backupSh, /rm -f "\$DEST\/memory\.bundle"/);
  assert.match(backupSh, /sqlite3 "\$DATA_DIR\/archive\.sqlite" "\.timeout 10000" "VACUUM INTO '\$escaped_tmp_db';"/);
  assert.doesNotMatch(backupSh, /\.backup\b/);
  assert.doesNotMatch(backupSh, /sqlite3 "\$tmp_db" "VACUUM;"/);
  assert.match(backupSh, /zstd -q -f -T0 "\$tmp_db" -o "\$tmp_zst"/);
  assert.match(backupSh, /mv -f "\$tmp_zst" "\$DEST\/archive\.sqlite\.zst"/);
  assert.match(backupSh, /rm -f "\$DEST\/archive\.sqlite"/);

  const backupNix = fs.readFileSync(path.resolve("pkgs/agent-memory-backup/default.nix"), "utf8");
  assert.match(backupNix, /\bzstd\b/);
  assert.match(backupNix, /\bjq\b/);
  assert.match(backupSh, /manifest\.json/);
  assert.match(backupSh, /sha256sum/);

  const hmNix = fs.readFileSync(path.resolve("modules/home-manager.nix"), "utf8");
  assert.match(hmNix, /backup\s*=\s*\{\s*\n\s*dir\s*=\s*cfg\.backup\.dir;\s*\n\s*keep\s*=\s*cfg\.backup\.keep;\s*\n\s*\};/);
  assert.match(hmNix, /backup\s*=\s*\{[\s\S]*?dir\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*null;/);
  assert.match(hmNix, /backup\s*=\s*\{[\s\S]*?keep\s*=\s*lib\.mkOption\s*\{[\s\S]*?default\s*=\s*null;/);
  assert.match(hmNix, /launchdStartCalendarInterval\s*=\s*lib\.mkOption/);
  assert.match(hmNix, /hasEmbeddedCredentials\s*=/);
  assert.match(hmNix, /assertion\s*=\s*!hasEmbeddedCredentials;/);
  assert.match(hmNix, /systemd\.user\.services\.agent-memory-backup[\s\S]*?NoNewPrivileges\s*=\s*true;/);
  assert.match(hmNix, /standardOutPath\s*=\s*lib\.mkOption/);
  assert.match(hmNix, /standardErrorPath\s*=\s*lib\.mkOption/);
  assert.match(hmNix, /StandardOutPath\s*=\s*cfg\.backup\.launchd\.standardOutPath;/);
  assert.match(hmNix, /StandardErrorPath\s*=\s*cfg\.backup\.launchd\.standardErrorPath;/);
  assert.match(hmNix, /launchd\.agents\.agent-memory-backup\s*=\s*lib\.mkIf\s+pkgs\.stdenv\.hostPlatform\.isDarwin/);
  assert.match(hmNix, /StartCalendarInterval\s*=\s*cfg\.backup\.launchdStartCalendarInterval;/);
  assert.match(hmNix, /launchd\.agents\.agent-memory-backup\s*=\s*lib\.mkIf\s+pkgs\.stdenv\.hostPlatform\.isDarwin\s*\{[\s\S]*?Umask\s*=\s*63;/);
  assert.match(hmNix, /AGENT_MEMORY_BACKUP_REPO\s*=\s*cfg\.backup\.repo;/);
});

test("README.md documents all 24 CLI commands in COMMAND_ORDER and includes backup, restore, edit, and unforget in CLI Commands", { skip: !fs.existsSync(path.resolve("README.md")) }, () => {
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  const cliCommandsSection = readme.match(/## CLI Commands[\s\S]*?(?=## CLI Reference)/)?.[0] || "";
  const cliReferenceSection = readme.match(/## CLI Reference[\s\S]*?(?=## Troubleshooting)/)?.[0] || "";

  for (const cmd of ["edit", "unforget", "backup", "restore"]) {
    assert.ok(
      cliCommandsSection.includes(`agent-memory ${cmd}`),
      `README CLI Commands section should include example for "${cmd}"`,
    );
  }

  for (const cmd of COMMAND_ORDER) {
    assert.ok(
      cliReferenceSection.includes(`| \`${cmd}\` |`),
      `README CLI Reference table should document command "${cmd}"`,
    );
  }
});
