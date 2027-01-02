{
  description = "Unified cross-agent memory: L2 SQLite FTS5 + Dreaming v3 + Side-model Recommender";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      lib = nixpkgs.lib;

      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});

      hmLib = lib.extend (
        _: _: {
          hm.dag.entryAfter = after: data: {
            inherit after data;
            before = [ ];
          };
        }
      );

      mkHmEval =
        evalPkgs: extraModules:
        hmLib.evalModules {
          modules = [
            (
              { lib, ... }:
              {
                options = {
                  assertions = lib.mkOption {
                    type = lib.types.listOf lib.types.attrs;
                    default = [ ];
                  };
                  warnings = lib.mkOption {
                    type = lib.types.listOf lib.types.str;
                    default = [ ];
                  };
                  home.packages = lib.mkOption {
                    type = lib.types.listOf lib.types.package;
                    default = [ ];
                  };
                  home.homeDirectory = lib.mkOption {
                    type = lib.types.str;
                    default = "/home/tester";
                  };
                  home.file = lib.mkOption {
                    type = lib.types.attrsOf lib.types.anything;
                    default = { };
                  };
                  home.activation = lib.mkOption {
                    type = lib.types.attrsOf lib.types.anything;
                    default = { };
                  };
                  xdg.configHome = lib.mkOption {
                    type = lib.types.str;
                    default = "/home/tester/.config";
                  };
                  xdg.stateHome = lib.mkOption {
                    type = lib.types.str;
                    default = "/home/tester/.local/state";
                  };
                  xdg.cacheHome = lib.mkOption {
                    type = lib.types.str;
                    default = "/home/tester/.cache";
                  };
                  xdg.configFile = lib.mkOption {
                    type = lib.types.attrsOf lib.types.anything;
                    default = { };
                  };
                  systemd.user.services = lib.mkOption {
                    type = lib.types.attrsOf lib.types.anything;
                    default = { };
                  };
                  systemd.user.timers = lib.mkOption {
                    type = lib.types.attrsOf lib.types.anything;
                    default = { };
                  };
                  launchd.agents = lib.mkOption {
                    type = lib.types.attrsOf lib.types.anything;
                    default = { };
                  };
                };
                config._module.args = {
                  pkgs = evalPkgs;
                };
              }
            )
            self.homeManagerModules.default
          ]
          ++ extraModules;
        };

      failedAssertions = eval: builtins.filter (a: !a.assertion) eval.config.assertions;
    in
    {
      packages = forAllSystems (pkgs: rec {
        agent-memory = pkgs.callPackage ./default.nix { };
        agent-memory-backup = pkgs.callPackage ./pkgs/agent-memory-backup { };
        default = agent-memory;
      });

      checks = forAllSystems (
        pkgs:
        let
          inherit (pkgs)
            deadnix
            jq
            nixfmt
            shellcheck
            ;
          system = pkgs.stdenv.hostPlatform.system;
          backupPkg = self.packages.${system}.agent-memory-backup;
          backupTestInputs = [
            backupPkg
            self.packages.${system}.agent-memory
            pkgs.git
            pkgs.jq
            pkgs.sqlite
            pkgs.zstd
          ]
          ++ (if pkgs.stdenv.hostPlatform.isLinux then [ pkgs.util-linux ] else [ pkgs.flock ]);

          backupRepo = "git@github.com:example/backup.git";
          expectedBackupSchedule = [
            {
              Hour = 3;
              Minute = 0;
            }
          ];

          hmLinuxEval = mkHmEval nixpkgs.legacyPackages.x86_64-linux [
            {
              programs.agent-memory = {
                enable = true;
                language = "en";
                backup = {
                  enable = true;
                  dir = "/home/tester/.local/state/agent-memory-backups";
                  keep = 7;
                  repo = backupRepo;
                };
              };
            }
          ];

          hmDarwinEval = mkHmEval nixpkgs.legacyPackages.aarch64-darwin [
            {
              programs.agent-memory = {
                enable = true;
                backup = {
                  enable = true;
                  repo = backupRepo;
                  launchd = {
                    standardOutPath = "/tmp/agent-memory-backup.out.log";
                    standardErrorPath = "/tmp/agent-memory-backup.err.log";
                  };
                };
              };
            }
          ];

          hmLifelogEval = mkHmEval nixpkgs.legacyPackages.x86_64-linux [
            {
              programs.agent-memory = {
                enable = true;
                lifelog = {
                  enable = true;
                  xiaomi.enable = true;
                  desktop.enable = true;
                  browser.enable = true;
                  appleHealth = {
                    enable = true;
                    ingest = {
                      enable = true;
                      tokenFile = "/run/secrets/apple-health-token";
                    };
                  };
                };
              };
            }
          ];

          hmAlmaPluginDefaultEval = mkHmEval nixpkgs.legacyPackages.x86_64-linux [
            {
              programs.agent-memory = {
                enable = true;
                lifelog = {
                  enable = true;
                  almaPlugin.enable = true;
                };
              };
            }
          ];

          hmAlmaPluginCustomEval = mkHmEval nixpkgs.legacyPackages.x86_64-linux [
            {
              programs.agent-memory = {
                enable = true;
                dataDir = "/home/tester/.local/state/custom-agent-memory";
                targets.alma.dir = "~/.alma-custom";
                lifelog = {
                  enable = true;
                  almaPlugin = {
                    enable = true;
                    includeBrowserDomains = false;
                    throttleMinutes = 15;
                  };
                };
              };
            }
          ];

          hmEmptyBackupRepoEval = mkHmEval pkgs [
            {
              programs.agent-memory.backup.enable = true;
            }
          ];

          hmEmbeddedCredsRepoEval = mkHmEval pkgs [
            {
              programs.agent-memory.backup = {
                enable = true;
                repo = "https://user:secret@github.com/example/backup.git";
              };
            }
          ];

          hmEmbeddedSshCredsRepoEval = mkHmEval pkgs [
            {
              programs.agent-memory.backup = {
                enable = true;
                repo = "ssh://user:secret@github.com/example/backup.git";
              };
            }
          ];

          hmRemovedApiKeyEval = mkHmEval pkgs [
            {
              programs.agent-memory = {
                enable = true;
                apiKey = "sk-plaintext-not-allowed";
              };
            }
          ];

          linuxServices = hmLinuxEval.config.systemd.user.services;
          linuxTimers = hmLinuxEval.config.systemd.user.timers;
          lifelogServices = hmLifelogEval.config.systemd.user.services;
          lifelogTimers = hmLifelogEval.config.systemd.user.timers;
          linuxActivation = hmLinuxEval.config.home.activation.agentMemoryTargets;
          darwinAgents = hmDarwinEval.config.launchd.agents;
          darwinBackupCfg = darwinAgents.agent-memory-backup.config;
          darwinBackupEnv = darwinBackupCfg.EnvironmentVariables;
          linuxConfigJson = hmLinuxEval.config.xdg.configFile."agent-memory/config.json".text;
          darwinConfigJson = hmDarwinEval.config.xdg.configFile."agent-memory/config.json".text;
          almaPluginDefaultFiles = hmAlmaPluginDefaultEval.config.xdg.configFile;
          almaPluginDefaultManifestJson =
            almaPluginDefaultFiles."alma/plugins/lifelog-context/manifest.json".text;
          almaPluginCustomFiles = hmAlmaPluginCustomEval.config.home.file;
          almaPluginCustomManifestJson =
            almaPluginCustomFiles.".alma-custom/plugins/lifelog-context/manifest.json".text;
          emptyRepoErrors = failedAssertions hmEmptyBackupRepoEval;
          embeddedCredsErrors = failedAssertions hmEmbeddedCredsRepoEval;
          embeddedSshCredsErrors = failedAssertions hmEmbeddedSshCredsRepoEval;
          apiKeyErrors = failedAssertions hmRemovedApiKeyEval;
        in
        {
          agent-memory = self.packages.${system}.agent-memory;
          agent-memory-backup = backupPkg;

          formatting = pkgs.runCommandLocal "formatting" { nativeBuildInputs = [ nixfmt ]; } ''
            find ${self} -name '*.nix' -print0 | xargs -0 nixfmt --check
            touch $out
          '';

          deadnix = pkgs.runCommandLocal "deadnix" { nativeBuildInputs = [ deadnix ]; } ''
            deadnix --fail ${self}
            touch $out
          '';

          shellcheck = pkgs.runCommandLocal "shellcheck" { nativeBuildInputs = [ shellcheck ]; } ''
            set -euo pipefail
            find ${self} -type f -name '*.sh' -print0 | xargs -0 shellcheck
            touch $out
          '';

          home-manager-eval =
            assert failedAssertions hmLinuxEval == [ ];
            assert linuxServices ? agent-memory-archive;
            assert linuxServices ? agent-memory-dream;
            assert linuxServices ? agent-memory-backup;
            assert linuxServices.agent-memory-archive.Service.UMask == "0077";
            assert linuxServices.agent-memory-dream.Service.UMask == "0077";
            assert linuxServices.agent-memory-backup.Service.UMask == "0077";
            assert linuxServices.agent-memory-backup.Service.NoNewPrivileges == true;
            assert linuxTimers ? agent-memory-archive;
            assert linuxTimers ? agent-memory-dream;
            assert linuxTimers ? agent-memory-backup;
            assert !(hmLinuxEval.config.systemd.user.services ? agent-memory-lifelog-desktop);
            assert !(hmLinuxEval.config.systemd.user.timers ? agent-memory-lifelog-xiaomi);
            assert !(hmLinuxEval.config.systemd.user.timers ? agent-memory-lifelog-browser);
            assert !(hmLinuxEval.config.xdg.configFile ? "alma/plugins/lifelog-context/manifest.json");
            assert !(hmLinuxEval.config.xdg.configFile ? "alma/plugins/lifelog-context/main.ts");
            assert failedAssertions hmLifelogEval == [ ];
            assert !(hmLifelogEval.config.xdg.configFile ? "alma/plugins/lifelog-context/manifest.json");
            assert !(hmLifelogEval.config.xdg.configFile ? "alma/plugins/lifelog-context/main.ts");
            assert failedAssertions hmAlmaPluginDefaultEval == [ ];
            assert almaPluginDefaultFiles ? "alma/plugins/lifelog-context/manifest.json";
            assert almaPluginDefaultFiles ? "alma/plugins/lifelog-context/main.ts";
            assert almaPluginDefaultFiles ? "alma/plugins/lifelog-context/core.ts";
            assert failedAssertions hmAlmaPluginCustomEval == [ ];
            assert
              !(hmAlmaPluginCustomEval.config.xdg.configFile ? "alma/plugins/lifelog-context/manifest.json");
            assert almaPluginCustomFiles ? ".alma-custom/plugins/lifelog-context/manifest.json";
            assert almaPluginCustomFiles ? ".alma-custom/plugins/lifelog-context/main.ts";
            assert almaPluginCustomFiles ? ".alma-custom/plugins/lifelog-context/core.ts";
            assert lifelogServices ? agent-memory-lifelog-xiaomi;
            assert lifelogServices ? agent-memory-lifelog-browser;
            assert lifelogServices ? agent-memory-lifelog-desktop;
            assert lifelogServices ? agent-memory-lifelog-apple-health;
            assert lifelogServices.agent-memory-lifelog-desktop.Service.UMask == "0077";
            assert lifelogTimers ? agent-memory-lifelog-xiaomi;
            assert lifelogTimers ? agent-memory-lifelog-browser;
            assert !(hmLinuxEval.config.launchd.agents ? agent-memory-archive);
            assert !(hmLinuxEval.config.launchd.agents ? agent-memory-backup);
            assert linuxActivation.after == [ "writeBoundary" ];
            assert failedAssertions hmDarwinEval == [ ];
            assert darwinAgents.agent-memory-archive.enable;
            assert darwinAgents.agent-memory-archive.config.Umask == 63;
            assert darwinAgents.agent-memory-dream.enable;
            assert darwinAgents.agent-memory-dream.config.Umask == 63;
            assert darwinAgents.agent-memory-backup.enable;
            assert darwinBackupCfg.ProcessType == "Background";
            assert darwinBackupCfg.Umask == 63;
            assert darwinBackupCfg.StartCalendarInterval == expectedBackupSchedule;
            assert darwinBackupCfg.StandardOutPath == "/tmp/agent-memory-backup.out.log";
            assert darwinBackupCfg.StandardErrorPath == "/tmp/agent-memory-backup.err.log";
            assert darwinBackupEnv.AGENT_MEMORY_BACKUP_REPO == backupRepo;
            assert !(hmDarwinEval.config.systemd.user.services ? agent-memory-backup);
            assert lib.any (a: lib.hasInfix "backup.repo" a.message) emptyRepoErrors;
            assert lib.any (a: lib.hasInfix "embed credentials" a.message) embeddedCredsErrors;
            assert lib.any (a: lib.hasInfix "embed credentials" a.message) embeddedSshCredsErrors;
            assert lib.any (a: lib.hasInfix "apiKey" a.message) apiKeyErrors;
            pkgs.runCommandLocal "home-manager-eval" { nativeBuildInputs = [ jq ]; } ''
              set -euo pipefail
              printf '%s' ${lib.escapeShellArg linuxConfigJson} | jq -e '
                .dataDir == "/home/tester/.local/state/agent-memory"
                and .language == "en"
                and .privacy.stripPrivateTags == true
                and .backup.dir == "/home/tester/.local/state/agent-memory-backups"
                and .backup.keep == 7
                and .lifelog.enable == false
                and .lifelog.backup == true
                and .lifelog.xiaomi.enable == false
                and .lifelog.appleHealth.enable == false
                and .lifelog.appleHealth.ingest.enable == false
                and .lifelog.desktop.enable == false
                and .lifelog.desktop.backend == "auto"
                and .lifelog.desktop.pollIntervalSeconds == 5
                and .lifelog.browser.enable == false
                and .dreaming.apiUrl == null
                and .dreaming.apiKeyFile == null
                and .dreaming.maxMemoryChars == 2000
                and .dreaming.maxIndexChars == 1600
                and .recommender.apiUrl == null
                and .recommender.apiKeyFile == null
                and .recommender.l1FallbackThreshold == 2
                and .recommender.neighborTurns == 0
                and .recommender.neighborMaxChars == 800
                and .recentConversations.maxMsgsPerSession == 5
                and .recentConversations.maxTotalChars == 4500
                and .targets.alma.enable == "auto"
                and .targets.alma.profile == "full"
                and .targets.alma.maxBytes == 12288
                and .targets.pi.profile == "compact"
                and .targets.pi.maxBytes == 10240
                and .targets.antigravity.profile == "compact"
                and .targets.antigravity.maxBytes == 10240
                and .targets.claude.enable == false
                and .targets.claude.profile == "compact"
                and .targets.claude.maxBytes == 10240
                and .targets.codex.enable == false
                and .targets.codex.profile == "compact"
                and .targets.codex.maxBytes == 10240
                and .targets.cursor.enable == false
                and .targets.cursor.profile == "compact"
                and .targets.cursor.maxBytes == 10240
                and (has("apiKey") | not)
              ' > /dev/null
              printf '%s' ${lib.escapeShellArg darwinConfigJson} | jq -e '
                .backup.dir == null
                and .backup.keep == null
              ' > /dev/null
              printf '%s' ${lib.escapeShellArg almaPluginDefaultManifestJson} | jq -e '
                .id == "lifelog-context"
                and .main == "main.ts"
                and .contributes.configuration.properties["lifelogContext.enabled"].default == true
                and .contributes.configuration.properties["lifelogContext.includeBrowserDomains"].default == true
                and .contributes.configuration.properties["lifelogContext.throttleMinutes"].default == 10
                and .contributes.configuration.properties["lifelogContext.dbPath"].default == "/home/tester/.local/state/agent-memory/lifelog.sqlite"
              ' > /dev/null
              printf '%s' ${lib.escapeShellArg almaPluginCustomManifestJson} | jq -e '
                .id == "lifelog-context"
                and .main == "main.ts"
                and .contributes.configuration.properties["lifelogContext.includeBrowserDomains"].default == false
                and .contributes.configuration.properties["lifelogContext.throttleMinutes"].default == 15
                and .contributes.configuration.properties["lifelogContext.dbPath"].default == "/home/tester/.local/state/custom-agent-memory/lifelog.sqlite"
              ' > /dev/null
              touch $out
            '';

          agent-memory-backup-test =
            pkgs.runCommandLocal "backup-test" { nativeBuildInputs = backupTestInputs; }
              ''
                set -euo pipefail

                export HOME="$TMPDIR/home"
                mkdir -p "$HOME"
                git config --global user.name "test-runner"
                git config --global user.email "test-runner@local"
                git config --global init.defaultBranch main

                BARE_REPO="$TMPDIR/backup.git"
                SEED_CLONE="$TMPDIR/seed-clone"
                DATA_DIR="$TMPDIR/data"
                CACHE_DIR="$TMPDIR/cache"

                # 1. Seed a bare backup repo with an unrelated sibling directory (alma/) to test sparse isolation.
                git init --bare "$BARE_REPO" >/dev/null
                git clone "$BARE_REPO" "$SEED_CLONE" >/dev/null 2>&1
                mkdir -p "$SEED_CLONE/alma"
                printf 'keep-alma-intact\n' > "$SEED_CLONE/alma/keep.txt"
                git -C "$SEED_CLONE" add -A
                git -C "$SEED_CLONE" commit -m "seed alma sibling" >/dev/null
                git -C "$SEED_CLONE" push origin main >/dev/null 2>&1

                # 2. Seed DATA_DIR with Markdown, git history, excluded files, state files, and SQLite DB.
                mkdir -p "$DATA_DIR/memory"
                printf '# Memory v1\n' > "$DATA_DIR/memory/MEMORY.md"
                printf 'lock-file\n' > "$DATA_DIR/memory/ephemeral.lock"
                printf 'tmp-file\n' > "$DATA_DIR/memory/ephemeral.tmp"
                git -C "$DATA_DIR/memory" init >/dev/null
                git -C "$DATA_DIR/memory" add MEMORY.md
                git -C "$DATA_DIR/memory" commit -m "memory v1" >/dev/null
                printf '# Recent\n' > "$DATA_DIR/RECENT.md"
                printf '{"ok":true}\n' > "$DATA_DIR/state.json"
                sqlite3 "$DATA_DIR/archive.sqlite" "CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO t VALUES (1, 'hello-backup');"

                export AGENT_MEMORY_DATA_DIR="$DATA_DIR"
                export AGENT_MEMORY_BACKUP_CACHE="$CACHE_DIR"
                export AGENT_MEMORY_BACKUP_REPO="file://$BARE_REPO"
                export AGENT_MEMORY_BACKUP_BRANCH="main"
                export AGENT_MEMORY_BACKUP_SUBDIR="agent-memory"
                export AGENT_MEMORY_BACKUP_RETRY_DELAY="0"

                # 3. Clean backup commit + SQLite .backup/VACUUM/quick_check/zstd + rsync exclusions + sparse isolation.
                agent-memory-backup
                VERIFY_CLONE="$TMPDIR/verify-1"
                git clone "$BARE_REPO" "$VERIFY_CLONE" >/dev/null 2>&1
                test "$(cat "$VERIFY_CLONE/alma/keep.txt")" = "keep-alma-intact"
                test "$(cat "$VERIFY_CLONE/agent-memory/memory/MEMORY.md")" = "# Memory v1"
                test ! -e "$VERIFY_CLONE/agent-memory/memory/ephemeral.lock"
                test ! -e "$VERIFY_CLONE/agent-memory/memory/ephemeral.tmp"
                test ! -e "$VERIFY_CLONE/agent-memory/memory/.git"
                test -f "$VERIFY_CLONE/agent-memory/memory.bundle"
                test -f "$VERIFY_CLONE/agent-memory/RECENT.md"
                test -f "$VERIFY_CLONE/agent-memory/state.json"
                test -f "$VERIFY_CLONE/agent-memory/archive.sqlite.zst"
                test ! -e "$VERIFY_CLONE/agent-memory/archive.sqlite"
                test -f "$VERIFY_CLONE/agent-memory/manifest.json"
                jq -e '
                  .version == 1
                  and .snapshotId == "agent-memory"
                  and .sqlite.present == true
                  and .sqlite.quickCheck == "ok"
                  and .sqlite.compressed == true
                  and .sqlite.file == "archive.sqlite.zst"
                  and .git.present == true
                  and .git.bundle == "memory.bundle"
                  and (.files["archive.sqlite.zst"].sha256 | length == 64)
                  and (.files["memory/MEMORY.md"].sha256 | length == 64)
                  and (.files["memory.bundle"].sha256 | length == 64)
                  and (.files["RECENT.md"].sha256 | length == 64)
                  and (.files["state.json"].sha256 | length == 64)
                  and (.totalBytes > 0)
                ' "$VERIFY_CLONE/agent-memory/manifest.json" > /dev/null
                zstd -q -d "$VERIFY_CLONE/agent-memory/archive.sqlite.zst" -o "$TMPDIR/restored.sqlite"
                test "$(sqlite3 "$TMPDIR/restored.sqlite" "PRAGMA quick_check;")" = "ok"
                test "$(sqlite3 "$TMPDIR/restored.sqlite" "SELECT body FROM t WHERE id = 1;")" = "hello-backup"

                # 3b. Restore from the cloned Git backup subdirectory via agent-memory restore without --force.
                RESTORE_DATA_DIR="$TMPDIR/restored-data"
                RESTORE_CFG="$TMPDIR/restore-config.json"
                jq -n --arg dataDir "$RESTORE_DATA_DIR" '{
                  dataDir: $dataDir,
                  targets: {
                    alma: { enable: false },
                    pi: { enable: false },
                    antigravity: { enable: false },
                    claude: { enable: false },
                    codex: { enable: false },
                    cursor: { enable: false }
                  }
                }' > "$RESTORE_CFG"
                AGENT_MEMORY_DATA_DIR="$RESTORE_DATA_DIR" agent-memory restore "$VERIFY_CLONE/agent-memory" --no-inject --json --config "$RESTORE_CFG" > "$TMPDIR/restore.json"
                jq -e '.manifestVerified == true and .sqliteCheck == "ok" and .restored.archiveSqlite == true and .restored.gitHistory == true' "$TMPDIR/restore.json" > /dev/null
                test "$(sqlite3 "$RESTORE_DATA_DIR/archive.sqlite" "SELECT body FROM t WHERE id = 1;")" = "hello-backup"

                # 4. Idempotent no-change run.
                HEAD_BEFORE="$(git --git-dir="$BARE_REPO" rev-parse refs/heads/main)"
                OUT_NOOP="$(agent-memory-backup)"
                echo "$OUT_NOOP" | grep -q "no changes"
                HEAD_AFTER="$(git --git-dir="$BARE_REPO" rev-parse refs/heads/main)"
                test "$HEAD_BEFORE" = "$HEAD_AFTER"

                # 5. SUBDIR traversal rejection.
                for bad_subdir in "../escape" "." ".." "a/../b" "/"; do
                  if AGENT_MEMORY_BACKUP_SUBDIR="$bad_subdir" agent-memory-backup 2>"$TMPDIR/subdir.err"; then
                    echo "Expected invalid subdir '$bad_subdir' to fail" >&2
                    exit 1
                  fi
                  grep -q "invalid subdir" "$TMPDIR/subdir.err"
                done

                # 6. flock contention exits cleanly with 0 and logs message.
                (
                  exec 8>"$CACHE_DIR/lock"
                  flock -x 8
                  sleep 2
                ) &
                LOCK_PID=$!
                sleep 0.2
                agent-memory-backup 2>"$TMPDIR/lock.err"
                grep -q "another instance is already running" "$TMPDIR/lock.err"
                wait "$LOCK_PID"

                # 7. Recovery from pre-existing wedged .git/rebase-merge state.
                mkdir -p "$CACHE_DIR/repo/.git/rebase-merge"
                printf '1\n' > "$CACHE_DIR/repo/.git/rebase-merge/msgnum"
                printf '# Memory v2 (wedged recovery)\n' > "$DATA_DIR/memory/MEMORY.md"
                agent-memory-backup 2>"$TMPDIR/wedged.err"
                grep -q "aborting stale rebase state" "$TMPDIR/wedged.err"
                test ! -d "$CACHE_DIR/repo/.git/rebase-merge"

                # 8. Recovery from simulated non-fast-forward push conflict + rebase conflict via one-shot pre-push hook.
                SENTINEL="$TMPDIR/trigger-conflict"
                touch "$SENTINEL"
                cat > "$CACHE_DIR/repo/.git/hooks/pre-push" <<EOF
                #!${lib.getExe pkgs.bash}
                set -euo pipefail
                if [[ -f "$SENTINEL" ]]; then
                  rm -f "$SENTINEL"
                  comp="$TMPDIR/competing-clone"
                  rm -rf "\$comp"
                  git clone "$BARE_REPO" "\$comp" >/dev/null 2>&1
                  printf 'concurrent-alma\n' > "\$comp/alma/concurrent.txt"
                  printf '# Competing Memory\n' > "\$comp/agent-memory/memory/MEMORY.md"
                  git -C "\$comp" add -A
                  git -C "\$comp" commit -m "competing push" >/dev/null
                  git -C "\$comp" push origin main >/dev/null 2>&1
                fi
                EOF
                chmod +x "$CACHE_DIR/repo/.git/hooks/pre-push"

                printf '# Memory v3 (conflict recovery)\n' > "$DATA_DIR/memory/MEMORY.md"
                agent-memory-backup 2>"$TMPDIR/conflict.err"
                grep -q "non-fast-forward" "$TMPDIR/conflict.err"
                test ! -d "$CACHE_DIR/repo/.git/rebase-merge"
                test ! -d "$CACHE_DIR/repo/.git/rebase-apply"

                VERIFY_CONFLICT="$TMPDIR/verify-conflict"
                git clone "$BARE_REPO" "$VERIFY_CONFLICT" >/dev/null 2>&1
                test "$(cat "$VERIFY_CONFLICT/alma/concurrent.txt")" = "concurrent-alma"
                test "$(cat "$VERIFY_CONFLICT/agent-memory/memory/MEMORY.md")" = "# Memory v3 (conflict recovery)"

                # 9. Auth/network/remote error classification fails without rebasing.
                rm -f "$CACHE_DIR/repo/.git/hooks/pre-push"
                git -C "$CACHE_DIR/repo" remote set-url --push origin "/nonexistent/remote.git"
                printf '# Memory v4 (auth error classification)\n' > "$DATA_DIR/memory/MEMORY.md"
                if agent-memory-backup 2>"$TMPDIR/auth.err"; then
                  echo "Expected push to nonexistent remote to fail" >&2
                  exit 1
                fi
                grep -q "auth/network/remote error" "$TMPDIR/auth.err"
                git -C "$CACHE_DIR/repo" remote set-url --push origin "file://$BARE_REPO"

                # 10. CLI flags (--help, --status, --dry-run, invalid flags) do not commit or push, and credentials are redacted.
                HEAD_CLI_BEFORE="$(git --git-dir="$BARE_REPO" rev-parse refs/heads/main)"
                HELP_OUT="$(agent-memory-backup --help)"
                grep -q "Usage: agent-memory-backup" <<< "$HELP_OUT"
                STATUS_OUT="$(AGENT_MEMORY_BACKUP_REPO="https://alice:super-secret@example.com/backup.git" agent-memory-backup --status)"
                grep -q "https://<REDACTED>@example.com/backup.git" <<< "$STATUS_OUT"
                if grep -q "super-secret" <<< "$STATUS_OUT"; then
                  echo "Expected --status to redact credentials" >&2
                  exit 1
                fi
                DRY_RUN_OUT="$(agent-memory-backup --dry-run)"
                grep -q "\[dry-run\]" <<< "$DRY_RUN_OUT"
                if agent-memory-backup --unknown-flag 2>"$TMPDIR/badflag.err"; then
                  echo "Expected unknown flag to fail" >&2
                  exit 1
                fi
                grep -q "unknown option" "$TMPDIR/badflag.err"
                test "$(git --git-dir="$BARE_REPO" rev-parse refs/heads/main)" = "$HEAD_CLI_BEFORE"

                # 11. Empty remote branch bootstrap pushes initial snapshot with manifest.json and archive.sqlite.zst.
                EMPTY_BARE="$TMPDIR/empty-backup.git"
                EMPTY_CACHE="$TMPDIR/empty-cache"
                git init --bare "$EMPTY_BARE" >/dev/null
                BOOT_OUT="$(AGENT_MEMORY_BACKUP_REPO="file://$EMPTY_BARE" AGENT_MEMORY_BACKUP_CACHE="$EMPTY_CACHE" agent-memory-backup)"
                grep -q "pushed to" <<< "$BOOT_OUT"
                BOOT_VERIFY_OUT="$(AGENT_MEMORY_BACKUP_REPO="file://$EMPTY_BARE" AGENT_MEMORY_BACKUP_CACHE="$EMPTY_CACHE" agent-memory-backup verify)"
                grep -q "verify ok" <<< "$BOOT_VERIFY_OUT"

                # 12. verify & restore (--ref, stale WAL/SHM cleanup, PRAGMA quick_check, pre-restore copy).
                GOOD_REF="$(git --git-dir="$BARE_REPO" rev-parse refs/heads/main)"
                VERIFY_OUT="$(agent-memory-backup verify --ref "$GOOD_REF")"
                grep -q "verify ok" <<< "$VERIFY_OUT"
                CLI_RESTORE_DIR="$TMPDIR/cli-restore-data"
                mkdir -p "$CLI_RESTORE_DIR"
                printf 'stale-wal' > "$CLI_RESTORE_DIR/archive.sqlite-wal"
                printf 'stale-shm' > "$CLI_RESTORE_DIR/archive.sqlite-shm"
                RESTORE_DRY_OUT="$(AGENT_MEMORY_DATA_DIR="$CLI_RESTORE_DIR" agent-memory-backup restore --dry-run --ref "$GOOD_REF")"
                grep -q "\[dry-run\]" <<< "$RESTORE_DRY_OUT"
                test -f "$CLI_RESTORE_DIR/archive.sqlite-wal"
                RESTORE_OUT="$(AGENT_MEMORY_DATA_DIR="$CLI_RESTORE_DIR" agent-memory-backup restore --ref "$GOOD_REF")"
                grep -q "restored snapshot" <<< "$RESTORE_OUT"
                test ! -e "$CLI_RESTORE_DIR/archive.sqlite-wal"
                test ! -e "$CLI_RESTORE_DIR/archive.sqlite-shm"
                test "$(sqlite3 "$CLI_RESTORE_DIR/archive.sqlite" "PRAGMA quick_check;")" = "ok"
                test "$(sqlite3 "$CLI_RESTORE_DIR/archive.sqlite" "SELECT body FROM t WHERE id = 1;")" = "hello-backup"
                test -d "$CLI_RESTORE_DIR/memory/.git"
                test -f "$CLI_RESTORE_DIR/RECENT.md"
                test -f "$CLI_RESTORE_DIR/state.json"

                touch $out
              '';
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            nodejs_24
            git
            sqlite
            nixfmt
            deadnix
            shellcheck
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt-tree);

      homeManagerModules = {
        default = import ./modules/home-manager.nix self;
        agent-memory = import ./modules/home-manager.nix self;
      };
    };
}
