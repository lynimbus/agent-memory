{
  lib,
  stdenvNoCC,
  makeWrapper,
  nodejs_24,
  git,
}:

stdenvNoCC.mkDerivation {
  pname = "agent-memory";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./bin
      ./src
      ./extensions
      ./test
    ];
  };

  nativeBuildInputs = [ makeWrapper ];

  dontBuild = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/lib/agent-memory" "$out/bin"
    cp -r bin src extensions "$out/lib/agent-memory/"

    makeWrapper "${lib.getExe nodejs_24}" "$out/bin/agent-memory" \
      --add-flags "--disable-warning=ExperimentalWarning" \
      --add-flags "$out/lib/agent-memory/bin/agent-memory.mjs" \
      --prefix PATH : "${lib.makeBinPath [ git ]}"

    makeWrapper "${lib.getExe nodejs_24}" "$out/bin/agent-memory-mcp" \
      --add-flags "--disable-warning=ExperimentalWarning" \
      --add-flags "$out/lib/agent-memory/bin/agent-memory-mcp.mjs" \
      --prefix PATH : "${lib.makeBinPath [ git ]}"

    runHook postInstall
  '';

  doInstallCheck = true;
  nativeInstallCheckInputs = [
    nodejs_24
    git
  ];
  installCheckPhase = ''
    runHook preInstallCheck
    node --disable-warning=ExperimentalWarning --test test/*.test.mjs
    runHook postInstallCheck
  '';

  meta = {
    description = "Unified cross-agent memory (L2 SQLite FTS5 + Dreaming v3 + Side-model Recommender)";
    mainProgram = "agent-memory";
    platforms = lib.platforms.unix;
  };
}
