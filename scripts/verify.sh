#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

QUICK=0
for arg in "$@"; do
  case "$arg" in
    --quick)
      QUICK=1
      ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/verify.sh [--quick]

Runs repository verification checks without Python or npm/yarn:
  1. Node.js syntax check for bin/*.mjs, src/*.mjs, src/store/*.mjs, test/*.mjs
  2. TypeScript strip + ESM syntax check for extensions/*.ts (zero external deps)
  3. Shell lint (shellcheck) when available
  4. Nix formatting (nixfmt --check) and dead-code check (deadnix) when available
  5. Full unit test suite (node --disable-warning=ExperimentalWarning --test test/*.test.mjs)
  6. Nix flake checks (nix flake check -L), skipped when --quick is passed
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

step() {
  printf '\n==> %s\n' "$1"
}

warn_skip() {
  printf '    [skip] %s\n' "$1"
}

if ! command -v node >/dev/null 2>&1; then
  echo "node (24+) is required to run verify.sh" >&2
  exit 1
fi

step "1/6 JS syntax check (node --check)"
mjs_files=(bin/*.mjs src/*.mjs src/store/*.mjs test/*.mjs)
for mjs_file in "${mjs_files[@]}"; do
  node --check "$mjs_file"
done
echo "    ok (${#mjs_files[@]} files)"

step "2/6 TypeScript syntax check (extensions/*.ts)"
ts_files=(extensions/*.ts)
for ts_file in "${ts_files[@]}"; do
  node --disable-warning=ExperimentalWarning --input-type=module -e '
    import fs from "node:fs";
    import { stripTypeScriptTypes } from "node:module";
    const src = fs.readFileSync(process.argv[1], "utf8");
    process.stdout.write(stripTypeScriptTypes(src));
  ' "$ts_file" | node --input-type=module --check
done
echo "    ok (${#ts_files[@]} files)"

step "3/6 Shell lint (shellcheck)"
if command -v shellcheck >/dev/null 2>&1; then
  sh_files=(pkgs/agent-memory-backup/agent-memory-backup.sh scripts/verify.sh)
  shellcheck "${sh_files[@]}"
  echo "    ok (${#sh_files[@]} files)"
else
  warn_skip "shellcheck not on PATH (covered by nix flake check)"
fi

step "4/6 Nix formatting & deadnix"
mapfile -t nix_files < <(find . -name '*.nix' -not -path './.git/*' -not -path './.jj/*' -not -path './result/*' | sort)
if command -v nixfmt >/dev/null 2>&1; then
  nixfmt --check "${nix_files[@]}"
  echo "    nixfmt ok (${#nix_files[@]} files)"
else
  warn_skip "nixfmt not on PATH (covered by nix flake check)"
fi
if command -v deadnix >/dev/null 2>&1; then
  deadnix --fail .
  echo "    deadnix ok"
else
  warn_skip "deadnix not on PATH (covered by nix flake check)"
fi

step "5/6 Unit tests (node:test, isolated HOME/XDG)"
test_home="$(mktemp -d "${TMPDIR:-/tmp}/agent-memory-verify-home.XXXXXX")"
trap 'rm -rf "$test_home"' EXIT
mkdir -p "$test_home/.config" "$test_home/.local/state" "$test_home/.cache"
env \
  -u AGENT_MEMORY_CONFIG \
  -u AGENT_MEMORY_DATA_DIR \
  -u AGENT_MEMORY_LANGUAGE \
  -u AGENT_MEMORY_PROVIDER \
  -u AGENT_MEMORY_API_URL \
  -u AGENT_MEMORY_API_KEY \
  -u AGENT_MEMORY_API_KEY_FILE \
  -u AGENT_MEMORY_DREAM_MODEL \
  -u AGENT_MEMORY_REC_MODEL \
  -u AGENT_MEMORY_EXCLUDED_PROJECTS \
  -u OPENAI_API_KEY \
  -u OPENAI_BASE_URL \
  -u OPENROUTER_API_KEY \
  -u DEEPSEEK_API_KEY \
  -u ANTHROPIC_API_KEY \
  -u GEMINI_API_KEY \
  -u GOOGLE_API_KEY \
  -u OLLAMA_API_KEY \
  HOME="$test_home" \
  XDG_CONFIG_HOME="$test_home/.config" \
  XDG_STATE_HOME="$test_home/.local/state" \
  XDG_CACHE_HOME="$test_home/.cache" \
  node --disable-warning=ExperimentalWarning --test test/*.test.mjs
rm -rf "$test_home"
trap - EXIT

step "6/6 Nix flake checks"
if [[ "$QUICK" -eq 1 ]]; then
  warn_skip "--quick passed; skipping nix flake check -L"
elif command -v nix >/dev/null 2>&1; then
  nix flake check -L
else
  warn_skip "nix not on PATH"
fi

printf '\nAll verification checks passed.\n'
