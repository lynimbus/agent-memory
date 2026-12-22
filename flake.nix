{
  description = "Unified cross-agent memory: L2 SQLite FTS5 + Dreaming v3 + Side-model Recommender";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: rec {
        agent-memory = pkgs.callPackage ./default.nix { };
        default = agent-memory;
      });

      checks = forAllSystems (pkgs: {
        agent-memory = self.packages.${pkgs.stdenv.hostPlatform.system}.agent-memory;
      });

      homeManagerModules = {
        default = import ./modules/home-manager.nix self;
        agent-memory = import ./modules/home-manager.nix self;
      };
    };
}
