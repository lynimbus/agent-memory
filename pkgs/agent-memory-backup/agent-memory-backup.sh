#!/usr/bin/env bash
set -euo pipefail
umask 077

# Format boundary vs. native `agent-memory backup` / `agent-memory restore` (src/backup.mjs):
#   - This script syncs the entire `memory/` directory via `rsync`, compresses `archive.sqlite`
#     to `archive.sqlite.zst` (removing the uncompressed DB), and does NOT generate `manifest.json`.
#   - Native CLI snapshots copy only `memory/MEMORY.md` and `memory/INDEX.md`, store uncompressed
#     `archive.sqlite`, and require `manifest.json` by default.
#   - Output directories from this script cannot be passed directly to `agent-memory restore`
#     without decompressing `archive.sqlite.zst` and using `--force`.

expand_home() {
  local p="$1"
  local tilde="~"
  if [[ "$p" == "$tilde" ]]; then
    printf '%s\n' "$HOME"
  elif [[ "$p" == "$tilde/"* ]]; then
    printf '%s\n' "$HOME/${p#"$tilde/"}"
  else
    printf '%s\n' "$p"
  fi
}

DATA_DIR="$(expand_home "${AGENT_MEMORY_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/agent-memory}")"
CACHE_DIR="$(expand_home "${AGENT_MEMORY_BACKUP_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/agent-memory-backup}")"
REPO_DIR="$CACHE_DIR/repo"
REPO_URL="${AGENT_MEMORY_BACKUP_REPO:-}"
BRANCH="${AGENT_MEMORY_BACKUP_BRANCH:-main}"
SUBDIR="${AGENT_MEMORY_BACKUP_SUBDIR:-agent-memory}"
RETRY_DELAY="${AGENT_MEMORY_BACKUP_RETRY_DELAY:-1}"

# Normalize and validate SUBDIR to prevent accidental root wipes or path traversal.
SUBDIR="${SUBDIR#/}"
SUBDIR="${SUBDIR%/}"
if [[ -z "$SUBDIR" || "$SUBDIR" == "." || "$SUBDIR" == ".." || "$SUBDIR" == *".."* || "$SUBDIR" == /* ]]; then
  echo "agent-memory-backup: invalid subdir: ${AGENT_MEMORY_BACKUP_SUBDIR:-<empty>}" >&2
  exit 1
fi

if [[ -z "$REPO_URL" ]]; then
  echo "agent-memory-backup: AGENT_MEMORY_BACKUP_REPO is required" >&2
  exit 1
fi

if [[ ! -d "$DATA_DIR" ]]; then
  echo "agent-memory-backup: source directory not found: $DATA_DIR" >&2
  exit 1
fi

# Non-interactive SSH so systemd/launchd runs fail fast instead of hanging on prompts.
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=15}"

mkdir -p "$CACHE_DIR"
exec 9>"$CACHE_DIR/lock"
flock -n 9 || {
  echo "agent-memory-backup: another instance is already running" >&2
  exit 0
}

tmp_db=""
tmp_zst=""
tmp_bundle=""
trap 'if [[ -n "$tmp_db" ]]; then rm -f "$tmp_db"; fi; if [[ -n "$tmp_zst" ]]; then rm -f "$tmp_zst"; fi; if [[ -n "$tmp_bundle" ]]; then rm -f "$tmp_bundle"; fi' EXIT

abort_stale_rebase() {
  if [[ -d "$REPO_DIR/.git/rebase-merge" || -d "$REPO_DIR/.git/rebase-apply" ]]; then
    echo "agent-memory-backup: aborting stale rebase state in $REPO_DIR" >&2
    git -C "$REPO_DIR" rebase --abort >/dev/null 2>&1 || rm -rf "$REPO_DIR/.git/rebase-merge" "$REPO_DIR/.git/rebase-apply"
  fi
}

clone_repo() {
  rm -rf "$REPO_DIR"
  git clone --depth=1 --filter=blob:none --sparse --branch "$BRANCH" --single-branch "$REPO_URL" "$REPO_DIR"
  git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
}

if [[ ! -d "$REPO_DIR/.git" ]]; then
  clone_repo
else
  current_url="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
  if [[ "$current_url" != "$REPO_URL" ]]; then
    clone_repo
  else
    abort_stale_rebase
    git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
    git -C "$REPO_DIR" fetch --depth=1 origin "$BRANCH"
    git -C "$REPO_DIR" checkout -B "$BRANCH" "origin/$BRANCH"
    git -C "$REPO_DIR" reset --hard "origin/$BRANCH"
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
  fi
fi

DEST="$REPO_DIR/$SUBDIR"

# Explicit whitelist of additional persisted state files; excludes locks, WAL/SHM, and rebuildable caches.
STATE_FILES=(
  RECENT.md
  state.json
)

stage_snapshot() {
  mkdir -p "$DEST"

  # Sync Git-versioned L0/L1 Markdown directory (MEMORY.md, INDEX.md, etc.) while excluding nested .git and lock files.
  if [[ -d "$DATA_DIR/memory" ]]; then
    mkdir -p "$DEST/memory"
    rsync -a --delete --exclude='.git' --exclude='*.lock' --exclude='*.tmp' "$DATA_DIR/memory/" "$DEST/memory/"
  else
    rm -rf "${DEST:?}/memory"
  fi

  # Preserve memory/.git commit history as a portable Git bundle alongside the plain Markdown files.
  if [[ -d "$DATA_DIR/memory/.git" ]] && git -C "$DATA_DIR/memory" rev-parse --verify HEAD >/dev/null 2>&1; then
    tmp_bundle="$(mktemp "$CACHE_DIR/memory.bundle.XXXXXX")"
    git -C "$DATA_DIR/memory" bundle create "$tmp_bundle" HEAD --all >/dev/null
    mv -f "$tmp_bundle" "$DEST/memory.bundle"
    tmp_bundle=""
  else
    rm -f "$DEST/memory.bundle"
  fi

  local f
  for f in "${STATE_FILES[@]}"; do
    if [[ -f "$DATA_DIR/$f" ]]; then
      cp -f "$DATA_DIR/$f" "$DEST/$f"
    else
      rm -f "$DEST/$f"
    fi
  done

  # Export active SQLite database safely via online backup API, compact via VACUUM, and compress with zstd.
  if [[ -f "$DATA_DIR/archive.sqlite" ]]; then
    tmp_db="$(mktemp "$CACHE_DIR/archive.sqlite.XXXXXX")"
    tmp_zst="$(mktemp "$CACHE_DIR/archive.sqlite.zst.XXXXXX")"
    sqlite3 "$DATA_DIR/archive.sqlite" ".timeout 10000" ".backup '$tmp_db'"
    sqlite3 "$tmp_db" "VACUUM;"
    grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;")
    zstd -q -f -T0 "$tmp_db" -o "$tmp_zst"
    rm -f "$tmp_db"
    tmp_db=""
    mv -f "$tmp_zst" "$DEST/archive.sqlite.zst"
    tmp_zst=""
    rm -f "$DEST/archive.sqlite"
  else
    rm -f "$DEST/archive.sqlite" "$DEST/archive.sqlite.zst"
  fi

  # Stage only the target subdirectory so sibling directories (e.g. alma/) are never touched.
  git -C "$REPO_DIR" add -A -- "$SUBDIR"
}

commit_snapshot() {
  local git_commit_args=()
  if ! git -C "$REPO_DIR" config user.name >/dev/null 2>&1; then
    git_commit_args+=(-c "user.name=agent-memory-backup")
  fi
  if ! git -C "$REPO_DIR" config user.email >/dev/null 2>&1; then
    git_commit_args+=(-c "user.email=agent-memory-backup@local")
  fi

  local timestamp
  timestamp="$(date '+%Y-%m-%d %H:%M %z')"
  git -C "$REPO_DIR" "${git_commit_args[@]}" commit -m "agent-memory: backup $timestamp"
}

is_non_fast_forward() {
  local err="$1"
  grep -Eqi '(\[rejected\]|non-fast-forward|fetch first|cannot lock ref)' <<<"$err"
}

stage_snapshot

if git -C "$REPO_DIR" diff --cached --quiet -- "$SUBDIR"; then
  echo "agent-memory-backup: no changes"
  exit 0
fi

commit_snapshot

for attempt in 1 2 3; do
  push_output=""
  if push_output="$(git -C "$REPO_DIR" push origin "$BRANCH" 2>&1)"; then
    echo "agent-memory-backup: pushed to $REPO_URL ($BRANCH:$SUBDIR)"
    exit 0
  fi

  if ! is_non_fast_forward "$push_output"; then
    echo "agent-memory-backup: push failed due to auth/network/remote error (attempt $attempt): $push_output" >&2
    exit 1
  fi

  echo "agent-memory-backup: push rejected (non-fast-forward, attempt $attempt): $push_output" >&2
  if (( attempt < 3 )); then
    if [[ "$RETRY_DELAY" =~ ^[0-9]+$ ]] && (( RETRY_DELAY > 0 )); then
      sleep $(( attempt * RETRY_DELAY ))
    fi
    abort_stale_rebase
    git -C "$REPO_DIR" fetch --depth=1 origin "$BRANCH"
    if ! git -C "$REPO_DIR" rebase --onto "origin/$BRANCH" HEAD~1 "$BRANCH"; then
      echo "agent-memory-backup: rebase failed on attempt $attempt; aborting rebase and re-staging $SUBDIR onto origin/$BRANCH" >&2
      git -C "$REPO_DIR" rebase --abort >/dev/null 2>&1 || rm -rf "$REPO_DIR/.git/rebase-merge" "$REPO_DIR/.git/rebase-apply"
      git -C "$REPO_DIR" checkout -B "$BRANCH" "origin/$BRANCH"
      git -C "$REPO_DIR" reset --hard "origin/$BRANCH"
      git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
      stage_snapshot
      if git -C "$REPO_DIR" diff --cached --quiet -- "$SUBDIR"; then
        echo "agent-memory-backup: no changes after resync"
        exit 0
      fi
      commit_snapshot
    fi
  fi
done

echo "agent-memory-backup: failed to push after 3 attempts" >&2
exit 1
