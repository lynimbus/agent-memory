{
  lib,
  stdenv,
  writeShellApplication,
  coreutils,
  flock,
  git,
  gnugrep,
  jq,
  openssh,
  rsync,
  sqlite,
  util-linux,
  zstd,
}:
writeShellApplication {
  name = "agent-memory-backup";
  runtimeInputs = [
    coreutils
    git
    gnugrep
    jq
    openssh
    rsync
    sqlite
    zstd
  ]
  ++ (if stdenv.hostPlatform.isLinux then [ util-linux ] else [ flock ]);
  text = builtins.readFile ./agent-memory-backup.sh;
  meta = {
    description = "Hot-backup agent-memory SQLite archive and L0/L1 Markdown state to a Git repository";
    mainProgram = "agent-memory-backup";
    platforms = lib.platforms.unix;
  };
}
