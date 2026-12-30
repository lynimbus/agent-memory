#!/usr/bin/env bash
set -euo pipefail
umask 077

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
chmod 700 "$CACHE_DIR"
exec 9>"$CACHE_DIR/lock"
flock -n 9 || {
  echo "agent-memory-backup: another instance is already running" >&2
  exit 0
}

tmp_db=""
tmp_zst=""
tmp_bundle=""
tmp_manifest=""
trap 'if [[ -n "$tmp_db" ]]; then rm -f "$tmp_db"; fi; if [[ -n "$tmp_zst" ]]; then rm -f "$tmp_zst"; fi; if [[ -n "$tmp_bundle" ]]; then rm -f "$tmp_bundle"; fi; if [[ -n "$tmp_manifest" ]]; then rm -f "$tmp_manifest"; fi' EXIT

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
chmod 700 "$REPO_DIR"

DEST="$REPO_DIR/$SUBDIR"

# Explicit whitelist of additional persisted state files; excludes locks, WAL/SHM, and rebuildable caches.
STATE_FILES=(
  RECENT.md
  state.json
)

collect_manifest_files() {
  local base="$1"
  local prefix="${2:-}"
  local entry rel
  for entry in "$base"/*; do
    [[ -e "$entry" ]] || continue
    rel="${prefix}${entry##*/}"
    if [[ -d "$entry" ]]; then
      collect_manifest_files "$entry" "$rel/"
    elif [[ -f "$entry" && "$rel" != "manifest.json" ]]; then
      printf '%s\n' "$rel"
    fi
  done
}

file_sha256() {
  local sha
  read -r sha _ < <(sha256sum "$1")
  printf '%s\n' "$sha"
}

file_size_bytes() {
  local size
  size="$(wc -c < "$1")"
  printf '%d\n' "$((size + 0))"
}

write_manifest() {
  local sqlite_present="$1"
  local sqlite_size="$2"
  local git_present="$3"
  local git_head="$4"
  local files_json='{}'
  local total_bytes=0
  local rel abs_path sha size

  while IFS= read -r rel; do
    [[ -n "$rel" ]] || continue
    abs_path="$DEST/$rel"
    sha="$(file_sha256 "$abs_path")"
    size="$(file_size_bytes "$abs_path")"
    total_bytes=$((total_bytes + size))
    files_json="$(
      jq -n \
        --argjson files "$files_json" \
        --arg rel "$rel" \
        --arg sha "$sha" \
        --argjson size "$size" \
        '$files + {($rel): {sha256: $sha, size: $size}}'
    )"
  done < <(collect_manifest_files "$DEST" | LC_ALL=C sort)

  local sqlite_json git_json created_at
  if [[ "$sqlite_present" == "true" ]]; then
    sqlite_json="$(
      jq -n \
        --argjson size "$sqlite_size" \
        '{present: true, quickCheck: "ok", size: $size, compressed: true, file: "archive.sqlite.zst"}'
    )"
  else
    sqlite_json='{"present":false,"quickCheck":"skipped","size":0}'
  fi

  if [[ "$git_present" == "true" ]]; then
    git_json="$(
      jq -n \
        --arg head "$git_head" \
        '{present: true, bundle: "memory.bundle", head: $head}'
    )"
  else
    git_json='{"present":false,"bundle":null,"head":null}'
  fi

  created_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  tmp_manifest="$(mktemp "$CACHE_DIR/manifest.json.XXXXXX")"
  jq -n \
    --arg snapshotId "$SUBDIR" \
    --arg createdAt "$created_at" \
    --arg sourceDataDir "$DATA_DIR" \
    --argjson sqlite "$sqlite_json" \
    --argjson git "$git_json" \
    --argjson files "$files_json" \
    --argjson totalBytes "$total_bytes" \
    '{
      version: 1,
      snapshotId: $snapshotId,
      createdAt: $createdAt,
      sourceDataDir: $sourceDataDir,
      sqlite: $sqlite,
      git: $git,
      files: $files,
      totalBytes: $totalBytes
    }' > "$tmp_manifest"

  # Preserve existing manifest.json when all non-timestamp fields are unchanged so no-op runs stay idempotent.
  if [[ -f "$DEST/manifest.json" ]] && \
     jq -e -n \
       --slurpfile existing "$DEST/manifest.json" \
       --slurpfile candidate "$tmp_manifest" \
       '($existing[0] | del(.createdAt)) == ($candidate[0] | del(.createdAt))' >/dev/null 2>&1; then
    rm -f "$tmp_manifest"
    tmp_manifest=""
  else
    mv -f "$tmp_manifest" "$DEST/manifest.json"
    tmp_manifest=""
  fi
}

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
  local git_present="false"
  local git_head=""
  if [[ -d "$DATA_DIR/memory/.git" ]] && git_head="$(git -C "$DATA_DIR/memory" rev-parse --verify HEAD 2>/dev/null)"; then
    tmp_bundle="$(mktemp "$CACHE_DIR/memory.bundle.XXXXXX")"
    git -C "$DATA_DIR/memory" bundle create "$tmp_bundle" HEAD --all >/dev/null
    mv -f "$tmp_bundle" "$DEST/memory.bundle"
    tmp_bundle=""
    git_present="true"
  else
    rm -f "$DEST/memory.bundle"
    git_head=""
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
  local sqlite_present="false"
  local sqlite_size=0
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
    sqlite_present="true"
    sqlite_size="$(file_size_bytes "$DEST/archive.sqlite.zst")"
  else
    rm -f "$DEST/archive.sqlite" "$DEST/archive.sqlite.zst"
  fi

  write_manifest "$sqlite_present" "$sqlite_size" "$git_present" "$git_head"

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
