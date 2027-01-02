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
BACKUP_LIFELOG="${AGENT_MEMORY_BACKUP_LIFELOG:-1}"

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

tmp_dir=""
tmp_bundle=""
tmp_manifest=""
tmp_fp=""
# shellcheck disable=SC2329
cleanup() {
  if [[ -n "$tmp_manifest" ]]; then
    rm -f "$tmp_manifest"
  fi
  if [[ -n "$tmp_dir" ]]; then
    rm -rf "$tmp_dir"
  fi
  if [[ -n "$tmp_bundle" ]]; then
    rm -f "$tmp_bundle"
  fi
  if [[ -n "$tmp_fp" ]]; then
    rm -f "$tmp_fp"
  fi
}
trap cleanup EXIT

if stat -c '%i:%s:%Y:%y:%Z:%z' / >/dev/null 2>&1; then
  STAT_FLAVOR="gnu"
elif stat -f '%i:%z:%Fm:%Fc' / >/dev/null 2>&1; then
  STAT_FLAVOR="bsd_ns"
else
  STAT_FLAVOR="bsd"
fi

stat_meta() {
  if [[ "$STAT_FLAVOR" == "gnu" ]]; then
    stat -c '%i:%s:%Y:%y:%Z:%z' "$1"
  elif [[ "$STAT_FLAVOR" == "bsd_ns" ]]; then
    stat -f '%i:%z:%Fm:%Fc' "$1"
  else
    stat -f '%i:%z:%m:%c' "$1"
  fi
}

hash_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  else
    shasum -a 256 | cut -d' ' -f1
  fi
}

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
REMOTE_HEAD="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
SCOPE_KEY="$(printf '%s\0%s\0%s' "$REPO_URL" "$BRANCH" "$SUBDIR" | hash_stdin)"
FINGERPRINT_FILE="$CACHE_DIR/fingerprint-${SCOPE_KEY}.state"

# Explicit whitelist of additional persisted state files; excludes locks, WAL/SHM, and rebuildable caches.
STATE_FILES=(
  RECENT.md
  state.json
)

collect_memory_tree_meta() {
  local base="$1"
  local rel_prefix="$2"
  local dir="$base"
  if [[ -n "$rel_prefix" ]]; then
    dir="$base/$rel_prefix"
  fi

  local entry name rel target
  for entry in "$dir"/*; do
    name="${entry##*/}"
    case "$name" in
      .git|*.lock|*.tmp)
        continue
        ;;
    esac
    if [[ -n "$rel_prefix" ]]; then
      rel="$rel_prefix/$name"
    else
      rel="$name"
    fi
    if [[ -L "$entry" ]]; then
      target="$(readlink "$entry")"
      printf 'L\t%s\t%s\n' "$rel" "$target"
    elif [[ -d "$entry" ]]; then
      printf 'D\t%s\n' "$rel"
      collect_memory_tree_meta "$base" "$rel"
    elif [[ -f "$entry" ]]; then
      printf 'F\t%s\t%s\n' "$rel" "$(hash_stdin <"$entry")"
    fi
  done
}

has_memory_git() {
  [[ -d "$DATA_DIR/memory/.git" ]] && git -C "$DATA_DIR/memory" rev-parse --verify HEAD >/dev/null 2>&1
}

compute_sqlite_fp() {
  {
    if [[ -f "$DATA_DIR/archive.sqlite" ]]; then
      printf 'archive.sqlite\tpresent\t%s\n' "$(stat_meta "$DATA_DIR/archive.sqlite")"
    else
      printf 'archive.sqlite\tabsent\n'
    fi
    if [[ -f "$DATA_DIR/archive.sqlite-wal" ]]; then
      printf 'archive.sqlite-wal\tpresent\t%s\n' "$(stat_meta "$DATA_DIR/archive.sqlite-wal")"
    else
      printf 'archive.sqlite-wal\tabsent\n'
    fi
    printf 'backup_lifelog\t%s\n' "$BACKUP_LIFELOG"
    if [[ "$BACKUP_LIFELOG" != "0" && -f "$DATA_DIR/lifelog.sqlite" ]]; then
      printf 'lifelog.sqlite\tpresent\t%s\n' "$(stat_meta "$DATA_DIR/lifelog.sqlite")"
      if [[ -f "$DATA_DIR/lifelog.sqlite-wal" ]]; then
        printf 'lifelog.sqlite-wal\tpresent\t%s\n' "$(stat_meta "$DATA_DIR/lifelog.sqlite-wal")"
      fi
    else
      printf 'lifelog.sqlite\tabsent\n'
    fi
  } | hash_stdin
}

compute_bundle_fp() {
  {
    if has_memory_git; then
      printf 'memory_git\tpresent\n'
      printf 'HEAD\t%s\n' "$(git -C "$DATA_DIR/memory" rev-parse HEAD)"
      { git -C "$DATA_DIR/memory" show-ref 2>/dev/null || true; } | LC_ALL=C sort
    else
      printf 'memory_git\tabsent\n'
    fi
  } | hash_stdin
}

compute_files_fp() {
  (
    shopt -s nullglob dotglob
    local f
    for f in "${STATE_FILES[@]}"; do
      if [[ -f "$DATA_DIR/$f" ]]; then
        printf 'state\t%s\tpresent\t%s\n' "$f" "$(hash_stdin <"$DATA_DIR/$f")"
      else
        printf 'state\t%s\tabsent\n' "$f"
      fi
    done
    if [[ -d "$DATA_DIR/memory" ]]; then
      printf 'memory_dir\tpresent\n'
      collect_memory_tree_meta "$DATA_DIR/memory" "" | LC_ALL=C sort
    else
      printf 'memory_dir\tabsent\n'
    fi
  ) | hash_stdin
}

sqlite_dest_ready() {
  if [[ -f "$DATA_DIR/archive.sqlite" ]]; then
    [[ -f "$DEST/archive.sqlite.zst" && ! -e "$DEST/archive.sqlite" ]] || return 1
  else
    [[ ! -e "$DEST/archive.sqlite.zst" && ! -e "$DEST/archive.sqlite" ]] || return 1
  fi
  if [[ "$BACKUP_LIFELOG" != "0" && -f "$DATA_DIR/lifelog.sqlite" ]]; then
    [[ -f "$DEST/lifelog.sqlite.zst" && ! -e "$DEST/lifelog.sqlite" ]] || return 1
  else
    [[ ! -e "$DEST/lifelog.sqlite.zst" && ! -e "$DEST/lifelog.sqlite" ]] || return 1
  fi
  return 0
}

bundle_dest_ready() {
  if has_memory_git; then
    [[ -f "$DEST/memory.bundle" ]]
  else
    [[ ! -e "$DEST/memory.bundle" ]]
  fi
}

files_dest_ready() {
  local f
  for f in "${STATE_FILES[@]}"; do
    if [[ -f "$DATA_DIR/$f" ]]; then
      [[ -f "$DEST/$f" ]] || return 1
    else
      [[ ! -e "$DEST/$f" ]] || return 1
    fi
  done
  if [[ -d "$DATA_DIR/memory" ]]; then
    [[ -d "$DEST/memory" ]] || return 1
  else
    [[ ! -e "$DEST/memory" ]] || return 1
  fi
  return 0
}

saved_version=""
saved_remote_head=""
saved_sqlite_fp=""
saved_bundle_fp=""
saved_files_fp=""
fp_valid=0

load_fingerprint() {
  saved_version=""
  saved_remote_head=""
  saved_sqlite_fp=""
  saved_bundle_fp=""
  saved_files_fp=""
  fp_valid=0

  if [[ ! -f "$FINGERPRINT_FILE" ]]; then
    return 0
  fi

  local key val
  while IFS='=' read -r key val; do
    case "$key" in
      version) saved_version="$val" ;;
      remote_head) saved_remote_head="$val" ;;
      sqlite_fp) saved_sqlite_fp="$val" ;;
      bundle_fp) saved_bundle_fp="$val" ;;
      files_fp) saved_files_fp="$val" ;;
    esac
  done <"$FINGERPRINT_FILE"

  if [[ "$saved_version" == "1" && -n "$REMOTE_HEAD" && "$saved_remote_head" == "$REMOTE_HEAD" ]]; then
    fp_valid=1
  fi
}

save_fingerprint() {
  local head_sha="$1"
  if [[ -z "$head_sha" ]]; then
    return 0
  fi
  tmp_fp="$(mktemp "$CACHE_DIR/fingerprint.tmp.XXXXXX")"
  {
    printf 'version=1\n'
    printf 'remote_head=%s\n' "$head_sha"
    printf 'sqlite_fp=%s\n' "$SQLITE_FP"
    printf 'bundle_fp=%s\n' "$BUNDLE_FP"
    printf 'files_fp=%s\n' "$FILES_FP"
  } >"$tmp_fp"
  mv -f "$tmp_fp" "$FINGERPRINT_FILE"
  tmp_fp=""
}

SQLITE_FP=""
BUNDLE_FP=""
FILES_FP=""

refresh_source_fingerprints() {
  SQLITE_FP="$(compute_sqlite_fp)"
  BUNDLE_FP="$(compute_bundle_fp)"
  FILES_FP="$(compute_files_fp)"
}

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
      printf "%s\n" "$rel"
    fi
  done
}

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    local sha
    read -r sha _ < <(sha256sum "$1")
    printf "%s\n" "$sha"
  else
    local sha
    read -r sha _ < <(shasum -a 256 "$1")
    printf "%s\n" "$sha"
  fi
}

file_size_bytes() {
  local size
  size="$(wc -c < "$1")"
  printf "%d\n" "$((size + 0))"
}

write_manifest() {
  local sqlite_present="$1"
  local sqlite_size="$2"
  local git_present="$3"
  local git_head="$4"
  local files_json="{}"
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

  created_at="$(date -u "+%Y-%m-%dT%H:%M:%SZ")"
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
  mv -f "$tmp_manifest" "$DEST/manifest.json"
  tmp_manifest=""
}

stage_snapshot() {
  mkdir -p "$DEST"
  local any_updated=0
  local sqlite_present="false"
  local sqlite_size=0
  local git_present="false"
  local git_head=""
  if [[ -f "$DEST/manifest.json" ]]; then
    sqlite_size="$(jq -r ".sqlite.size // 0" "$DEST/manifest.json" 2>/dev/null || echo 0)"
    if [[ ! "$sqlite_size" =~ ^[0-9]+$ ]]; then sqlite_size=0; fi
  fi

  # Sync Git-versioned L0/L1 Markdown directory and whitelisted state files unless unchanged.
  if ! (( fp_valid )) || [[ "$saved_files_fp" != "$FILES_FP" ]] || ! files_dest_ready; then
    any_updated=1
    if [[ -d "$DATA_DIR/memory" ]]; then
      mkdir -p "$DEST/memory"
      rsync -ac --delete --exclude='.git' --exclude='*.lock' --exclude='*.tmp' "$DATA_DIR/memory/" "$DEST/memory/"
    else
      rm -rf "${DEST:?}/memory"
    fi

    local f
    for f in "${STATE_FILES[@]}"; do
      if [[ -f "$DATA_DIR/$f" ]]; then
        cp -f "$DATA_DIR/$f" "$DEST/$f"
      else
        rm -f "$DEST/$f"
      fi
    done
  fi

  # Preserve memory/.git commit history as a portable Git bundle unless refs are unchanged.
  if ! (( fp_valid )) || [[ "$saved_bundle_fp" != "$BUNDLE_FP" ]] || ! bundle_dest_ready; then
    any_updated=1
    if has_memory_git; then
      tmp_bundle="$(mktemp "$CACHE_DIR/memory.bundle.XXXXXX")"
      git -C "$DATA_DIR/memory" bundle create "$tmp_bundle" HEAD --all >/dev/null
      mv -f "$tmp_bundle" "$DEST/memory.bundle"
      tmp_bundle=""
    else
      rm -f "$DEST/memory.bundle"
    fi
  fi

  # Export active SQLite database in a single compacted pass via VACUUM INTO, verify integrity, and compress with zstd.
  if ! (( fp_valid )) || [[ "$saved_sqlite_fp" != "$SQLITE_FP" ]] || ! sqlite_dest_ready; then
    any_updated=1
    if [[ -f "$DATA_DIR/archive.sqlite" ]]; then
      local tmp_db tmp_zst escaped_tmp_db sq
      tmp_dir="$(mktemp -d "$CACHE_DIR/archive.XXXXXX")"
      tmp_db="$tmp_dir/archive.sqlite"
      tmp_zst="$tmp_dir/archive.sqlite.zst"
      sq="'"
      escaped_tmp_db="${tmp_db//"$sq"/"$sq$sq"}"
      sqlite3 "$DATA_DIR/archive.sqlite" ".timeout 10000" "VACUUM INTO '$escaped_tmp_db';"
      grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;")
      sqlite_size="$(file_size_bytes "$tmp_db")"
      zstd -q -f -T0 "$tmp_db" -o "$tmp_zst"
      mv -f "$tmp_zst" "$DEST/archive.sqlite.zst"
      rm -rf "$tmp_dir"
      tmp_dir=""
      rm -f "$DEST/archive.sqlite"
    else
      rm -f "$DEST/archive.sqlite" "$DEST/archive.sqlite.zst"
    fi

    if [[ "$BACKUP_LIFELOG" != "0" && -f "$DATA_DIR/lifelog.sqlite" ]]; then
      local tmp_ll_db tmp_ll_zst escaped_tmp_ll sq_ll
      tmp_dir="$(mktemp -d "$CACHE_DIR/lifelog.XXXXXX")"
      tmp_ll_db="$tmp_dir/lifelog.sqlite"
      tmp_ll_zst="$tmp_dir/lifelog.sqlite.zst"
      sq_ll="'"
      escaped_tmp_ll="${tmp_ll_db//"$sq_ll"/"$sq_ll$sq_ll"}"
      sqlite3 "$DATA_DIR/lifelog.sqlite" ".timeout 10000" "VACUUM INTO '$escaped_tmp_ll';"
      grep -qx "ok" < <(sqlite3 "$tmp_ll_db" "PRAGMA quick_check;")
      zstd -q -f -T0 "$tmp_ll_db" -o "$tmp_ll_zst"
      mv -f "$tmp_ll_zst" "$DEST/lifelog.sqlite.zst"
      rm -rf "$tmp_dir"
      tmp_dir=""
      rm -f "$DEST/lifelog.sqlite"
    else
      rm -f "$DEST/lifelog.sqlite" "$DEST/lifelog.sqlite.zst"
    fi
  fi

  if [[ -f "$DEST/archive.sqlite.zst" ]]; then
    sqlite_present="true"
  else
    sqlite_size=0
  fi
  if [[ -f "$DEST/memory.bundle" ]] && has_memory_git; then
    git_present="true"
    git_head="$(git -C "$DATA_DIR/memory" rev-parse --verify HEAD 2>/dev/null || true)"
  fi
  if (( any_updated )) || [[ ! -f "$DEST/manifest.json" ]]; then
    write_manifest "$sqlite_present" "$sqlite_size" "$git_present" "$git_head"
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

load_fingerprint
refresh_source_fingerprints

if (( fp_valid )) \
  && [[ "$saved_sqlite_fp" == "$SQLITE_FP" ]] && sqlite_dest_ready \
  && [[ "$saved_bundle_fp" == "$BUNDLE_FP" ]] && bundle_dest_ready \
  && [[ "$saved_files_fp" == "$FILES_FP" ]] && files_dest_ready \
  && [[ -f "$DEST/manifest.json" ]]; then
  echo "agent-memory-backup: no changes"
  exit 0
fi

stage_snapshot

if git -C "$REPO_DIR" diff --cached --quiet -- "$SUBDIR"; then
  save_fingerprint "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
  echo "agent-memory-backup: no changes"
  exit 0
fi

commit_snapshot

for attempt in 1 2 3; do
  push_output=""
  if push_output="$(git -C "$REPO_DIR" push origin "$BRANCH" 2>&1)"; then
    save_fingerprint "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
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
      fp_valid=0
      refresh_source_fingerprints
      stage_snapshot
      if git -C "$REPO_DIR" diff --cached --quiet -- "$SUBDIR"; then
        save_fingerprint "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
        echo "agent-memory-backup: no changes after resync"
        exit 0
      fi
      commit_snapshot
    fi
  fi
done

echo "agent-memory-backup: failed to push after 3 attempts" >&2
exit 1
