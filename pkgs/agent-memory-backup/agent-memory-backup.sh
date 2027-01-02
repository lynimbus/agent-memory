#!/usr/bin/env bash
set -euo pipefail
umask 077

# ---------------------------------------------------------------------------
# Constants & Runtime State
# ---------------------------------------------------------------------------
# Explicit whitelist of additional persisted state files; excludes locks, WAL/SHM, and rebuildable caches.
STATE_FILES=(
  RECENT.md
  state.json
)

TMP_FILES=()
TMP_DIRS=()
tmp_dir=""
tmp_bundle=""
tmp_manifest=""
tmp_fp=""
VERIFIED_DB=""
VERIFIED_LIFELOG_DB=""
RESTORE_IN_PROGRESS=0
PRE_RESTORE_DIR=""
REPO_DIR_REAL=""
DEST_REAL=""

# ---------------------------------------------------------------------------
# Helpers: Path Expansion, URL Redaction, Cleanup, Rollback
# ---------------------------------------------------------------------------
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

redact_url() {
  local url="$1"
  if [[ "$url" =~ ^([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@]+@(.*)$ ]]; then
    printf '%s<REDACTED>@%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
  else
    printf '%s\n' "$url"
  fi
}

redact_stream_urls() {
  local line
  local re='(.*://)[^/@[:space:]'\''"]+@(.*)'
  while IFS= read -r line || [[ -n "$line" ]]; do
    while [[ "$line" =~ $re ]]; do
      line="${BASH_REMATCH[1]}<REDACTED>@${BASH_REMATCH[2]}"
    done
    printf '%s\n' "$line"
  done
}

# Run a git command that may print REPO_URL to stderr, redacting any embedded
# credentials in stderr while preserving stdout and exit status.
LAST_GIT_STDERR=""
run_git_remote() {
  local err_file rc=0
  LAST_GIT_STDERR=""
  err_file="$(mktemp "${CACHE_DIR:-/tmp}/git-err.XXXXXX")"
  TMP_FILES+=("$err_file")
  if git "$@" 2>"$err_file"; then
    rc=0
  else
    rc=$?
  fi
  if [[ -s "$err_file" ]]; then
    LAST_GIT_STDERR="$(redact_stream_urls <"$err_file")"
    printf '%s\n' "$LAST_GIT_STDERR" >&2
  fi
  rm -f -- "$err_file"
  return "$rc"
}

# shellcheck disable=SC2329
rollback_restore() {
  local f
  if [[ -z "$PRE_RESTORE_DIR" || ! -d "$PRE_RESTORE_DIR" || -z "${DATA_DIR:-}" ]]; then
    return 0
  fi
  printf 'agent-memory-backup: restore failed; rolling back %s from %s\n' "$DATA_DIR" "$PRE_RESTORE_DIR" >&2

  for f in "${STATE_FILES[@]}" archive.sqlite archive.sqlite-wal archive.sqlite-shm lifelog.sqlite lifelog.sqlite-wal lifelog.sqlite-shm; do
    if [[ -f "$PRE_RESTORE_DIR/$f" && ! -L "$PRE_RESTORE_DIR/$f" ]]; then
      cp -f -- "$PRE_RESTORE_DIR/$f" "$DATA_DIR/$f" || true
      chmod 600 -- "$DATA_DIR/$f" || true
    else
      rm -f -- "$DATA_DIR/$f" || true
    fi
  done

  if [[ -d "$PRE_RESTORE_DIR/memory" && ! -L "$PRE_RESTORE_DIR/memory" ]]; then
    mkdir -p -- "$DATA_DIR/memory" || true
    rsync -a --delete --no-links -- "$PRE_RESTORE_DIR/memory/" "$DATA_DIR/memory/" || true
    chmod 700 -- "$DATA_DIR/memory" || true
  else
    rm -rf -- "${DATA_DIR:?}/memory" || true
  fi
}

# shellcheck disable=SC2329
cleanup() {
  local item
  if (( RESTORE_IN_PROGRESS == 1 )); then
    rollback_restore
  fi
  if [[ -n "$tmp_manifest" ]]; then
    rm -f -- "$tmp_manifest"
  fi
  if [[ -n "$tmp_dir" ]]; then
    rm -rf -- "$tmp_dir"
  fi
  if [[ -n "$tmp_bundle" ]]; then
    rm -f -- "$tmp_bundle"
  fi
  if [[ -n "$tmp_fp" ]]; then
    rm -f -- "$tmp_fp"
  fi
  if (( ${#TMP_FILES[@]} > 0 )); then
    for item in "${TMP_FILES[@]}"; do
      if [[ -n "$item" && -e "$item" ]]; then
        rm -f -- "$item"
      fi
    done
  fi
  if (( ${#TMP_DIRS[@]} > 0 )); then
    for item in "${TMP_DIRS[@]}"; do
      if [[ -n "$item" && -e "$item" ]]; then
        rm -rf -- "$item"
      fi
    done
  fi
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Usage & Status
# ---------------------------------------------------------------------------
print_usage() {
  local default_cfg="${XDG_CONFIG_HOME:-$HOME/.config}/agent-memory-backup/config.env"
  cat <<EOF
Usage: agent-memory-backup [COMMAND] [OPTIONS]

Commands:
  backup              Back up agent-memory data to Git (default when omitted)
  verify              Fetch snapshot and verify integrity without modifying DATA_DIR
  restore             Safely restore agent-memory data from Git into DATA_DIR

Options:
  -h, --help          Show this help message and exit
  --status            Show resolved configuration and directory status without modifying anything
  --dry-run           Preview backup or restore changes without committing, pushing, or modifying DATA_DIR
  --config <path>     Load configuration from <path> instead of the default XDG config file
  --ref <commit>      Target Git commit, tag, or ref for verify or restore

Configuration file (safe key=value, no shell evaluation):
  ${default_cfg}
  Override path via --config <path> or AGENT_MEMORY_BACKUP_CONFIG.

Environment variables (override config file values):
  AGENT_MEMORY_BACKUP_REPO         Git repository URL (required for backup/verify/restore)
  AGENT_MEMORY_BACKUP_BRANCH       Git branch name (default: main)
  AGENT_MEMORY_BACKUP_SUBDIR       Target subdirectory in the Git repo (default: agent-memory)
  AGENT_MEMORY_DATA_DIR            Data directory (default: \${XDG_STATE_HOME:-\$HOME/.local/state}/agent-memory)
  AGENT_MEMORY_BACKUP_CACHE        Cache directory (default: \${XDG_CACHE_HOME:-\$HOME/.cache}/agent-memory-backup)
  AGENT_MEMORY_BACKUP_RETRY_DELAY  Base retry delay in seconds for push retries (default: 1)
  AGENT_MEMORY_BACKUP_LIFELOG      Back up lifelog.sqlite alongside archive.sqlite (default: 1; set 0 to disable)
  AGENT_MEMORY_BACKUP_CONFIG       Path to config.env file
EOF
}

print_status() {
  local safe_repo="<unset>"
  if [[ -n "$REPO_URL" ]]; then
    safe_repo="$(redact_url "$REPO_URL")"
  fi
  local cfg_state="missing"
  if [[ -f "$CONFIG_FILE" ]]; then
    cfg_state="present"
  fi
  local data_state="missing"
  if [[ -d "$DATA_DIR" ]]; then
    data_state="present"
  fi
  local repo_state="missing"
  if [[ -d "$REPO_DIR/.git" ]]; then
    repo_state="present"
  fi

  printf 'agent-memory-backup status\n'
  printf '  config_file: %s (%s)\n' "$CONFIG_FILE" "$cfg_state"
  printf '  repo:        %s\n' "$safe_repo"
  printf '  branch:      %s\n' "$BRANCH"
  printf '  subdir:      %s\n' "$SUBDIR"
  printf '  data_dir:    %s (%s)\n' "$DATA_DIR" "$data_state"
  printf '  cache_dir:   %s\n' "$CACHE_DIR"
  printf '  local_repo:  %s (%s)\n' "$REPO_DIR" "$repo_state"
}

# ---------------------------------------------------------------------------
# Safe XDG Config Loader (no source / no eval)
# ---------------------------------------------------------------------------
trim_whitespace() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

strip_matching_quotes() {
  local v="$1"
  if [[ ${#v} -ge 2 ]]; then
    if [[ "${v:0:1}" == '"' && "${v: -1}" == '"' ]]; then
      v="${v:1:${#v}-2}"
    elif [[ "${v:0:1}" == "'" && "${v: -1}" == "'" ]]; then
      v="${v:1:${#v}-2}"
    fi
  fi
  printf '%s' "$v"
}

load_config_file() {
  local path="$1"
  local line trimmed key val

  if [[ ! -f "$path" ]]; then
    return 0
  fi

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    trimmed="$(trim_whitespace "$line")"
    if [[ -z "$trimmed" || "${trimmed:0:1}" == "#" ]]; then
      continue
    fi
    if [[ "$trimmed" != *=* ]]; then
      continue
    fi
    key="$(trim_whitespace "${trimmed%%=*}")"
    val="$(trim_whitespace "${trimmed#*=}")"
    val="$(strip_matching_quotes "$val")"

    case "$key" in
      AGENT_MEMORY_BACKUP_REPO)
        CFG_REPO_URL="$val"
        ;;
      AGENT_MEMORY_BACKUP_BRANCH)
        CFG_BRANCH="$val"
        ;;
      AGENT_MEMORY_BACKUP_SUBDIR)
        CFG_SUBDIR="$val"
        ;;
      AGENT_MEMORY_DATA_DIR)
        CFG_DATA_DIR="$val"
        ;;
      AGENT_MEMORY_BACKUP_CACHE)
        CFG_CACHE_DIR="$val"
        ;;
      AGENT_MEMORY_BACKUP_RETRY_DELAY)
        CFG_RETRY_DELAY="$val"
        ;;
      AGENT_MEMORY_BACKUP_LIFELOG)
        CFG_BACKUP_LIFELOG="$val"
        ;;
      *)
        printf 'agent-memory-backup: ignoring unsupported config key: %s\n' "$key" >&2
        ;;
    esac
  done <"$path"
}

# ---------------------------------------------------------------------------
# Validation & Path Containment
# ---------------------------------------------------------------------------
validate_inputs() {
  local raw_subdir="$SUBDIR"
  # Normalize and validate SUBDIR to prevent accidental root wipes or path traversal.
  SUBDIR="${SUBDIR#/}"
  SUBDIR="${SUBDIR%/}"
  if [[ -z "$SUBDIR" || "$SUBDIR" == "." || "$SUBDIR" == ".." || "$SUBDIR" == *".."* || "$SUBDIR" == /* ]]; then
    echo "agent-memory-backup: invalid subdir: ${raw_subdir:-<empty>}" >&2
    exit 1
  fi

  if [[ -z "$REPO_URL" ]]; then
    echo "agent-memory-backup: AGENT_MEMORY_BACKUP_REPO is required (via environment variable or $CONFIG_FILE; run --help for usage)" >&2
    exit 1
  fi
  if [[ "$REPO_URL" == -* ]]; then
    echo "agent-memory-backup: invalid AGENT_MEMORY_BACKUP_REPO (must not start with -)" >&2
    exit 1
  fi
  if [[ -z "$BRANCH" || "$BRANCH" == -* ]]; then
    echo "agent-memory-backup: invalid AGENT_MEMORY_BACKUP_BRANCH: $BRANCH" >&2
    exit 1
  fi
  if ! git check-ref-format --branch "$BRANCH" >/dev/null 2>&1; then
    echo "agent-memory-backup: invalid Git branch name: $BRANCH" >&2
    exit 1
  fi
  if [[ -z "$DATA_DIR" || "$DATA_DIR" == -* ]]; then
    echo "agent-memory-backup: invalid AGENT_MEMORY_DATA_DIR: $DATA_DIR" >&2
    exit 1
  fi
  if [[ -z "$CACHE_DIR" || "$CACHE_DIR" == -* ]]; then
    echo "agent-memory-backup: invalid AGENT_MEMORY_BACKUP_CACHE: $CACHE_DIR" >&2
    exit 1
  fi
  if [[ -n "$TARGET_REF" ]]; then
    if [[ "$TARGET_REF" == -* || "$TARGET_REF" =~ [[:space:]] ]]; then
      echo "agent-memory-backup: invalid --ref value: $TARGET_REF" >&2
      exit 1
    fi
  fi
}

assert_contained() {
  local base_real="$1"
  local target="$2"
  local target_real

  if [[ -L "$target" ]]; then
    printf 'agent-memory-backup: refusing symlink path: %s\n' "$target" >&2
    return 1
  fi
  if [[ -e "$target" ]]; then
    target_real="$(realpath -e -- "$target")"
    if [[ "$target_real" != "$base_real" && "$target_real" != "$base_real/"* ]]; then
      printf 'agent-memory-backup: path escapes containment (%s): %s\n' "$base_real" "$target" >&2
      return 1
    fi
  fi
  return 0
}

is_safe_rel_path() {
  local rel="$1"
  if [[ -z "$rel" || "$rel" == /* || "$rel" == ".." || "$rel" == "../"* || "$rel" == *"/.." || "$rel" == *"/../"* ]]; then
    return 1
  fi
  return 0
}

assert_no_symlinks_in_dir() {
  local dir="$1"
  local skip_git="${2:-0}"
  local entry name
  (
    shopt -s nullglob dotglob
    for entry in "$dir"/*; do
      name="${entry##*/}"
      if (( skip_git == 1 )) && [[ "$name" == ".git" ]]; then
        continue
      fi
      if [[ -L "$entry" ]]; then
        printf 'agent-memory-backup: refusing symlink in snapshot: %s\n' "$entry" >&2
        exit 1
      fi
      if [[ -d "$entry" ]]; then
        assert_no_symlinks_in_dir "$entry" 0
      fi
    done
  )
}

assert_no_git_symlinks() {
  local repo="$1"
  local pathspec="${2:-}"
  local tree_out line mode
  if [[ -n "$pathspec" ]]; then
    tree_out="$(git -C "$repo" ls-tree -r HEAD -- "$pathspec" 2>/dev/null || true)"
  else
    tree_out="$(git -C "$repo" ls-tree -r HEAD 2>/dev/null || true)"
  fi
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    mode="${line%% *}"
    if [[ "$mode" == "120000" ]]; then
      printf 'agent-memory-backup: refusing symlink entry in Git tree: %s\n' "$line" >&2
      return 1
    fi
  done <<<"$tree_out"
  return 0
}

# ---------------------------------------------------------------------------
# Locking, Stat & Hashing Helpers
# ---------------------------------------------------------------------------
init_cache_and_lock() {
  mkdir -p "$CACHE_DIR"
  chmod 700 "$CACHE_DIR"
  exec 9>"$CACHE_DIR/lock"
  chmod 600 "$CACHE_DIR/lock"
  flock -n 9 || {
    echo "agent-memory-backup: another instance is already running" >&2
    exit 0
  }
}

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

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    local sha
    read -r sha _ < <(sha256sum "$1")
    printf '%s\n' "$sha"
  else
    local sha
    read -r sha _ < <(shasum -a 256 "$1")
    printf '%s\n' "$sha"
  fi
}

file_size_bytes() {
  local size
  size="$(wc -c < "$1")"
  printf '%d\n' "$((size + 0))"
}

# ---------------------------------------------------------------------------
# Git Helpers
# ---------------------------------------------------------------------------
abort_stale_rebase() {
  if [[ -d "$REPO_DIR/.git/rebase-merge" || -d "$REPO_DIR/.git/rebase-apply" ]]; then
    echo "agent-memory-backup: aborting stale rebase state in $REPO_DIR" >&2
    git -C "$REPO_DIR" rebase --abort >/dev/null 2>&1 || rm -rf "$REPO_DIR/.git/rebase-merge" "$REPO_DIR/.git/rebase-apply"
  fi
  if [[ -f "$REPO_DIR/.git/MERGE_HEAD" ]]; then
    git -C "$REPO_DIR" merge --abort >/dev/null 2>&1 || rm -f "$REPO_DIR/.git/MERGE_HEAD"
  fi
  if [[ -f "$REPO_DIR/.git/CHERRY_PICK_HEAD" ]]; then
    git -C "$REPO_DIR" cherry-pick --abort >/dev/null 2>&1 || rm -f "$REPO_DIR/.git/CHERRY_PICK_HEAD"
  fi
}

# Returns 0 if remote branch exists, 1 if remote is reachable but branch is missing.
# Exits non-zero if remote is unreachable / authentication fails.
remote_branch_exists() {
  local output
  if ! output="$(run_git_remote ls-remote --heads -- "$REPO_URL" "refs/heads/$BRANCH")"; then
    printf 'agent-memory-backup: failed to query remote repository: %s\n' "$SAFE_REPO_URL" >&2
    exit 1
  fi
  if [[ -n "$output" ]]; then
    return 0
  fi
  return 1
}

init_local_repo_for_bootstrap() {
  local current_url=""
  if [[ -d "$REPO_DIR/.git" ]]; then
    current_url="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
  fi
  if [[ ! -d "$REPO_DIR/.git" || "$current_url" != "$REPO_URL" ]]; then
    rm -rf "$REPO_DIR"
    mkdir -p "$REPO_DIR"
    git -C "$REPO_DIR" init -b "$BRANCH" >/dev/null
    git -C "$REPO_DIR" config core.symlinks false
    git -C "$REPO_DIR" remote add -- origin "$REPO_URL"
    git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
  else
    abort_stale_rebase
    git -C "$REPO_DIR" config core.symlinks false
    git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
    git -C "$REPO_DIR" symbolic-ref HEAD "refs/heads/$BRANCH"
    git -C "$REPO_DIR" rm -rf --cached --ignore-unmatch -- . >/dev/null 2>&1 || true
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR" >/dev/null
  fi
  chmod 700 "$REPO_DIR"
}

clone_repo() {
  rm -rf "$REPO_DIR"
  run_git_remote -c core.symlinks=false clone \
    --depth=1 --filter=blob:none --sparse \
    --branch "$BRANCH" --single-branch \
    -- "$REPO_URL" "$REPO_DIR"
  git -C "$REPO_DIR" config core.symlinks false
  git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
  chmod 700 "$REPO_DIR"
}

sync_existing_or_clone_branch() {
  local current_url=""
  if [[ ! -d "$REPO_DIR/.git" ]]; then
    clone_repo
  else
    current_url="$(git -C "$REPO_DIR" remote get-url origin 2>/dev/null || true)"
    if [[ "$current_url" != "$REPO_URL" ]]; then
      clone_repo
    else
      abort_stale_rebase
      git -C "$REPO_DIR" config core.symlinks false
      git -C "$REPO_DIR" sparse-checkout set "$SUBDIR"
      run_git_remote -C "$REPO_DIR" fetch --depth=1 -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
      git -C "$REPO_DIR" checkout -f -B "$BRANCH" "origin/$BRANCH"
      git -C "$REPO_DIR" reset --hard "origin/$BRANCH"
      git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
      chmod 700 "$REPO_DIR"
    fi
  fi
}

checkout_target_ref() {
  local resolved_ref
  if ! remote_branch_exists; then
    printf 'agent-memory-backup: remote branch %s does not exist on %s\n' "$BRANCH" "$SAFE_REPO_URL" >&2
    exit 1
  fi
  sync_existing_or_clone_branch

  if [[ -n "$TARGET_REF" ]]; then
    if ! git -C "$REPO_DIR" cat-file -e "${TARGET_REF}^{commit}" 2>/dev/null; then
      if ! run_git_remote -C "$REPO_DIR" fetch --depth=1 -- origin "$TARGET_REF" >/dev/null 2>&1; then
        if [[ -f "$REPO_DIR/.git/shallow" ]]; then
          run_git_remote -C "$REPO_DIR" fetch --unshallow -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
        else
          run_git_remote -C "$REPO_DIR" fetch -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
        fi
      fi
    fi
    if ! resolved_ref="$(git -C "$REPO_DIR" rev-parse --verify "${TARGET_REF}^{commit}" 2>/dev/null)"; then
      printf 'agent-memory-backup: could not resolve ref: %s\n' "$TARGET_REF" >&2
      exit 1
    fi
    git -C "$REPO_DIR" config core.symlinks false
    git -C "$REPO_DIR" checkout -f --detach "$resolved_ref"
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
  fi
}

# ---------------------------------------------------------------------------
# Fingerprinting & Snapshot Staging (Backup)
# ---------------------------------------------------------------------------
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
      printf '%s\n' "$rel"
    fi
  done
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

# ---------------------------------------------------------------------------
# Subcommand: backup
# ---------------------------------------------------------------------------
cmd_backup() {
  local bootstrap=0 attempt

  if [[ ! -d "$DATA_DIR" ]]; then
    echo "agent-memory-backup: source directory not found: $DATA_DIR" >&2
    exit 1
  fi

  init_cache_and_lock

  if remote_branch_exists; then
    bootstrap=0
  else
    bootstrap=1
  fi

  if (( DRY_RUN == 1 )); then
    if (( bootstrap == 1 )); then
      local f
      printf 'agent-memory-backup: [dry-run] remote branch %s does not exist on %s; would initialize branch and push:\n' "$BRANCH" "$SAFE_REPO_URL"
      if [[ -d "$DATA_DIR/memory" ]]; then
        printf '  A  %s/memory/\n' "$SUBDIR"
      fi
      if has_memory_git; then
        printf '  A  %s/memory.bundle\n' "$SUBDIR"
      fi
      for f in "${STATE_FILES[@]}"; do
        if [[ -f "$DATA_DIR/$f" ]]; then
          printf '  A  %s/%s\n' "$SUBDIR" "$f"
        fi
      done
      if [[ -f "$DATA_DIR/archive.sqlite" ]]; then
        printf '  A  %s/archive.sqlite.zst\n' "$SUBDIR"
      fi
      if [[ "$BACKUP_LIFELOG" != "0" && -f "$DATA_DIR/lifelog.sqlite" ]]; then
        printf '  A  %s/lifelog.sqlite.zst\n' "$SUBDIR"
      fi
      printf '  A  %s/manifest.json\n' "$SUBDIR"
      return 0
    fi

    sync_existing_or_clone_branch
    REMOTE_HEAD="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
    load_fingerprint
    refresh_source_fingerprints

    if (( fp_valid )) \
      && [[ "$saved_sqlite_fp" == "$SQLITE_FP" ]] && sqlite_dest_ready \
      && [[ "$saved_bundle_fp" == "$BUNDLE_FP" ]] && bundle_dest_ready \
      && [[ "$saved_files_fp" == "$FILES_FP" ]] && files_dest_ready \
      && [[ -f "$DEST/manifest.json" ]]; then
      printf 'agent-memory-backup: [dry-run] no changes\n'
      return 0
    fi

    stage_snapshot
    if git -C "$REPO_DIR" diff --cached --quiet -- "$SUBDIR"; then
      printf 'agent-memory-backup: [dry-run] no changes\n'
    else
      printf 'agent-memory-backup: [dry-run] planned changes for %s (%s:%s):\n' "$SAFE_REPO_URL" "$BRANCH" "$SUBDIR"
      git -C "$REPO_DIR" diff --cached --name-status -- "$SUBDIR"
    fi
    git -C "$REPO_DIR" reset --hard "origin/$BRANCH" >/dev/null
    git -C "$REPO_DIR" clean -fd -- "$SUBDIR" >/dev/null
    return 0
  fi

  if (( bootstrap == 1 )); then
    init_local_repo_for_bootstrap
    REMOTE_HEAD=""
  else
    sync_existing_or_clone_branch
    REMOTE_HEAD="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
  fi

  load_fingerprint
  refresh_source_fingerprints

  if (( bootstrap == 0 )) && (( fp_valid )) \
    && [[ "$saved_sqlite_fp" == "$SQLITE_FP" ]] && sqlite_dest_ready \
    && [[ "$saved_bundle_fp" == "$BUNDLE_FP" ]] && bundle_dest_ready \
    && [[ "$saved_files_fp" == "$FILES_FP" ]] && files_dest_ready \
    && [[ -f "$DEST/manifest.json" ]]; then
    echo "agent-memory-backup: no changes"
    return 0
  fi

  stage_snapshot

  if git -C "$REPO_DIR" diff --cached --quiet -- "$SUBDIR"; then
    if (( bootstrap == 0 )); then
      save_fingerprint "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
    fi
    echo "agent-memory-backup: no changes"
    return 0
  fi

  commit_snapshot

  for attempt in 1 2 3; do
    if run_git_remote -C "$REPO_DIR" push -- origin "refs/heads/$BRANCH:refs/heads/$BRANCH"; then
      save_fingerprint "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
      printf 'agent-memory-backup: pushed to %s (%s:%s)\n' "$SAFE_REPO_URL" "$BRANCH" "$SUBDIR"
      return 0
    fi

    if ! is_non_fast_forward "$LAST_GIT_STDERR"; then
      printf 'agent-memory-backup: push failed due to auth/network/remote error (attempt %s): %s\n' "$attempt" "$LAST_GIT_STDERR" >&2
      exit 1
    fi

    printf 'agent-memory-backup: push rejected (non-fast-forward, attempt %s): %s\n' "$attempt" "$LAST_GIT_STDERR" >&2
    if (( attempt < 3 )); then
      if [[ "$RETRY_DELAY" =~ ^[0-9]+$ ]] && (( RETRY_DELAY > 0 )); then
        sleep $(( attempt * RETRY_DELAY ))
      fi
      abort_stale_rebase
      run_git_remote -C "$REPO_DIR" fetch --depth=1 -- origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
      if (( bootstrap == 1 )) || ! git -C "$REPO_DIR" rebase --onto "origin/$BRANCH" HEAD~1 "$BRANCH"; then
        printf 'agent-memory-backup: rebase failed on attempt %s; aborting rebase and re-staging %s onto origin/%s\n' "$attempt" "$SUBDIR" "$BRANCH" >&2
        git -C "$REPO_DIR" rebase --abort >/dev/null 2>&1 || rm -rf "$REPO_DIR/.git/rebase-merge" "$REPO_DIR/.git/rebase-apply"
        git -C "$REPO_DIR" checkout -f -B "$BRANCH" "origin/$BRANCH"
        git -C "$REPO_DIR" reset --hard "origin/$BRANCH"
        git -C "$REPO_DIR" clean -fd -- "$SUBDIR"
        bootstrap=0
        fp_valid=0
        refresh_source_fingerprints
        stage_snapshot
        if git -C "$REPO_DIR" diff --cached --quiet -- "$SUBDIR"; then
          save_fingerprint "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
          echo "agent-memory-backup: no changes after resync"
          return 0
        fi
        commit_snapshot
      fi
    fi
  done

  echo "agent-memory-backup: failed to push after 3 attempts" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Snapshot Verification Helper (shared by verify and restore)
# ---------------------------------------------------------------------------
VERIFIED_ITEM_COUNT=0

verify_snapshot_dir() {
  local keep_verified_db="${1:-0}"
  local f rel expected_sha expected_size actual_sha actual_size
  local tmp_bundle_dir tmp_db

  VERIFIED_DB=""
  VERIFIED_LIFELOG_DB=""
  VERIFIED_ITEM_COUNT=0

  REPO_DIR_REAL="$(realpath -e -- "$REPO_DIR")"
  if [[ ! -d "$DEST" || -L "$DEST" ]]; then
    printf 'agent-memory-backup: backup directory %s missing or invalid in snapshot\n' "$SUBDIR" >&2
    exit 1
  fi
  assert_contained "$REPO_DIR_REAL" "$DEST"
  DEST_REAL="$(realpath -e -- "$DEST")"

  # Reject any symlinks both in the Git tree under SUBDIR and on disk in DEST.
  assert_no_git_symlinks "$REPO_DIR" "$SUBDIR"
  assert_no_symlinks_in_dir "$DEST" 0

  # Verify manifest.json checksums and sizes when present (legacy snapshots may omit manifest.json).
  if [[ -e "$DEST/manifest.json" ]]; then
    if [[ -L "$DEST/manifest.json" || ! -f "$DEST/manifest.json" ]]; then
      printf 'agent-memory-backup: verify failed: invalid manifest.json\n' >&2
      exit 1
    fi
    assert_contained "$DEST_REAL" "$DEST/manifest.json"
    if ! jq -e 'type == "object" and (.files | type == "object")' "$DEST/manifest.json" >/dev/null 2>&1; then
      printf 'agent-memory-backup: verify failed: malformed manifest.json\n' >&2
      exit 1
    fi

    while IFS= read -r rel; do
      [[ -n "$rel" ]] || continue
      if ! is_safe_rel_path "$rel"; then
        printf 'agent-memory-backup: verify failed: unsafe path in manifest.json: %s\n' "$rel" >&2
        exit 1
      fi
      if [[ -L "$DEST/$rel" ]]; then
        printf 'agent-memory-backup: verify failed: symlink listed in manifest.json: %s\n' "$rel" >&2
        exit 1
      fi
      if [[ ! -f "$DEST/$rel" ]]; then
        printf 'agent-memory-backup: verify failed: file missing from snapshot: %s\n' "$rel" >&2
        exit 1
      fi
      assert_contained "$DEST_REAL" "$DEST/$rel"

      expected_size="$(jq -r --arg k "$rel" '.files[$k].size // empty' "$DEST/manifest.json")"
      if [[ -n "$expected_size" ]]; then
        actual_size="$(file_size_bytes "$DEST/$rel")"
        if [[ "$actual_size" != "$expected_size" ]]; then
          printf 'agent-memory-backup: verify failed: size mismatch for %s (expected %s, got %s)\n' "$rel" "$expected_size" "$actual_size" >&2
          exit 1
        fi
      fi

      expected_sha="$(jq -r --arg k "$rel" '.files[$k].sha256 // empty' "$DEST/manifest.json")"
      if [[ -n "$expected_sha" ]]; then
        actual_sha="$(file_sha256 "$DEST/$rel")"
        if [[ "$actual_sha" != "$expected_sha" ]]; then
          printf 'agent-memory-backup: verify failed: checksum mismatch for %s\n' "$rel" >&2
          exit 1
        fi
      fi
    done < <(jq -r '.files | keys[]' "$DEST/manifest.json")
  fi

  # Verify whitelisted state files and memory/ directory containment.
  for f in "${STATE_FILES[@]}"; do
    if [[ -L "$DEST/$f" ]]; then
      printf 'agent-memory-backup: verify failed: unexpected symlink %s\n' "$DEST/$f" >&2
      exit 1
    fi
    if [[ -f "$DEST/$f" ]]; then
      assert_contained "$DEST_REAL" "$DEST/$f"
      VERIFIED_ITEM_COUNT=$((VERIFIED_ITEM_COUNT + 1))
    fi
  done

  if [[ -L "$DEST/memory" ]]; then
    printf 'agent-memory-backup: verify failed: unexpected symlink %s\n' "$DEST/memory" >&2
    exit 1
  fi
  if [[ -d "$DEST/memory" ]]; then
    assert_contained "$DEST_REAL" "$DEST/memory"
    VERIFIED_ITEM_COUNT=$((VERIFIED_ITEM_COUNT + 1))
  fi

  # Verify memory.bundle integrity and absence of symlinks in bundled Git tree.
  if [[ -L "$DEST/memory.bundle" ]]; then
    printf 'agent-memory-backup: verify failed: unexpected symlink %s\n' "$DEST/memory.bundle" >&2
    exit 1
  fi
  if [[ -f "$DEST/memory.bundle" ]]; then
    assert_contained "$DEST_REAL" "$DEST/memory.bundle"
    tmp_bundle_dir="$(mktemp -d "$CACHE_DIR/bundle-verify.XXXXXX")"
    TMP_DIRS+=("$tmp_bundle_dir")
    if ! git -c core.symlinks=false clone --quiet "$DEST/memory.bundle" "$tmp_bundle_dir/repo" >/dev/null 2>&1; then
      printf 'agent-memory-backup: verify failed: memory.bundle is invalid or corrupted\n' >&2
      exit 1
    fi
    if ! git -C "$tmp_bundle_dir/repo" rev-parse --verify HEAD >/dev/null 2>&1; then
      printf 'agent-memory-backup: verify failed: memory.bundle has no valid HEAD commit\n' >&2
      exit 1
    fi
    assert_no_git_symlinks "$tmp_bundle_dir/repo"
    rm -rf -- "$tmp_bundle_dir"
    VERIFIED_ITEM_COUNT=$((VERIFIED_ITEM_COUNT + 1))
  fi

  # Verify archive.sqlite.zst (or legacy uncompressed archive.sqlite) with PRAGMA quick_check.
  if [[ -L "$DEST/archive.sqlite.zst" ]]; then
    printf 'agent-memory-backup: verify failed: unexpected symlink %s\n' "$DEST/archive.sqlite.zst" >&2
    exit 1
  fi
  if [[ -L "$DEST/archive.sqlite" ]]; then
    printf 'agent-memory-backup: verify failed: unexpected symlink %s\n' "$DEST/archive.sqlite" >&2
    exit 1
  fi
  if [[ -f "$DEST/archive.sqlite.zst" ]]; then
    assert_contained "$DEST_REAL" "$DEST/archive.sqlite.zst"
    tmp_db="$(mktemp "$CACHE_DIR/archive.verify.XXXXXX")"
    TMP_FILES+=("$tmp_db")
    if ! zstd -q -d -f -o "$tmp_db" -- "$DEST/archive.sqlite.zst" >/dev/null 2>&1; then
      printf 'agent-memory-backup: verify failed: could not decompress archive.sqlite.zst\n' >&2
      exit 1
    fi
    if ! grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;" 2>/dev/null || true); then
      printf 'agent-memory-backup: verify failed: archive.sqlite.zst failed PRAGMA quick_check\n' >&2
      exit 1
    fi
    if (( keep_verified_db == 1 )); then
      VERIFIED_DB="$tmp_db"
    else
      rm -f -- "$tmp_db"
    fi
    VERIFIED_ITEM_COUNT=$((VERIFIED_ITEM_COUNT + 1))
  elif [[ -f "$DEST/archive.sqlite" ]]; then
    assert_contained "$DEST_REAL" "$DEST/archive.sqlite"
    if ! grep -qx "ok" < <(sqlite3 "$DEST/archive.sqlite" "PRAGMA quick_check;" 2>/dev/null || true); then
      printf 'agent-memory-backup: verify failed: archive.sqlite failed PRAGMA quick_check\n' >&2
      exit 1
    fi
    if (( keep_verified_db == 1 )); then
      VERIFIED_DB="$DEST/archive.sqlite"
    fi
    VERIFIED_ITEM_COUNT=$((VERIFIED_ITEM_COUNT + 1))
  fi

  # Verify optional lifelog.sqlite.zst (or uncompressed lifelog.sqlite) with PRAGMA quick_check.
  if [[ -L "$DEST/lifelog.sqlite.zst" ]]; then
    printf 'agent-memory-backup: verify failed: unexpected symlink %s\n' "$DEST/lifelog.sqlite.zst" >&2
    exit 1
  fi
  if [[ -L "$DEST/lifelog.sqlite" ]]; then
    printf 'agent-memory-backup: verify failed: unexpected symlink %s\n' "$DEST/lifelog.sqlite" >&2
    exit 1
  fi
  if [[ -f "$DEST/lifelog.sqlite.zst" ]]; then
    assert_contained "$DEST_REAL" "$DEST/lifelog.sqlite.zst"
    tmp_db="$(mktemp "$CACHE_DIR/lifelog.verify.XXXXXX")"
    TMP_FILES+=("$tmp_db")
    if ! zstd -q -d -f -o "$tmp_db" -- "$DEST/lifelog.sqlite.zst" >/dev/null 2>&1; then
      printf 'agent-memory-backup: verify failed: could not decompress lifelog.sqlite.zst\n' >&2
      exit 1
    fi
    if ! grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;" 2>/dev/null || true); then
      printf 'agent-memory-backup: verify failed: lifelog.sqlite.zst failed PRAGMA quick_check\n' >&2
      exit 1
    fi
    if (( keep_verified_db == 1 )); then
      VERIFIED_LIFELOG_DB="$tmp_db"
    else
      rm -f -- "$tmp_db"
    fi
    VERIFIED_ITEM_COUNT=$((VERIFIED_ITEM_COUNT + 1))
  elif [[ -f "$DEST/lifelog.sqlite" ]]; then
    assert_contained "$DEST_REAL" "$DEST/lifelog.sqlite"
    if ! grep -qx "ok" < <(sqlite3 "$DEST/lifelog.sqlite" "PRAGMA quick_check;" 2>/dev/null || true); then
      printf 'agent-memory-backup: verify failed: lifelog.sqlite failed PRAGMA quick_check\n' >&2
      exit 1
    fi
    if (( keep_verified_db == 1 )); then
      VERIFIED_LIFELOG_DB="$DEST/lifelog.sqlite"
    fi
    VERIFIED_ITEM_COUNT=$((VERIFIED_ITEM_COUNT + 1))
  fi

  if (( VERIFIED_ITEM_COUNT == 0 )); then
    printf 'agent-memory-backup: verify failed: no restorable artifacts found in %s\n' "$SUBDIR" >&2
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# Subcommand: verify
# ---------------------------------------------------------------------------
cmd_verify() {
  local commit_sha

  init_cache_and_lock
  checkout_target_ref
  verify_snapshot_dir 0

  commit_sha="$(git -C "$REPO_DIR" rev-parse --short HEAD)"
  printf 'agent-memory-backup: verify ok (%s @ %s, %s item(s) checked)\n' "$SAFE_REPO_URL" "$commit_sha" "$VERIFIED_ITEM_COUNT"
}

# ---------------------------------------------------------------------------
# Subcommand: restore
# ---------------------------------------------------------------------------
create_pre_restore_snapshot() {
  local f snap_dir
  snap_dir="$CACHE_DIR/pre-restore-$(date '+%Y%m%dT%H%M%S')-$$"
  mkdir -p -- "$snap_dir"
  chmod 700 -- "$snap_dir"

  for f in "${STATE_FILES[@]}" archive.sqlite archive.sqlite-wal archive.sqlite-shm lifelog.sqlite lifelog.sqlite-wal lifelog.sqlite-shm; do
    if [[ -f "$DATA_DIR/$f" && ! -L "$DATA_DIR/$f" ]]; then
      cp -f -- "$DATA_DIR/$f" "$snap_dir/$f"
      chmod 600 -- "$snap_dir/$f"
    fi
  done

  if [[ -d "$DATA_DIR/memory" && ! -L "$DATA_DIR/memory" ]]; then
    mkdir -p -- "$snap_dir/memory"
    chmod 700 -- "$snap_dir/memory"
    rsync -a --no-links -- "$DATA_DIR/memory/" "$snap_dir/memory/"
  fi

  PRE_RESTORE_DIR="$snap_dir"
}

cmd_restore() {
  local f commit_sha tmp_file tmp_db stage_memory old_memory

  init_cache_and_lock
  checkout_target_ref
  verify_snapshot_dir 1

  commit_sha="$(git -C "$REPO_DIR" rev-parse --short HEAD)"

  if (( DRY_RUN == 1 )); then
    printf 'agent-memory-backup: [dry-run] planned restore from %s (%s) into %s:\n' "$SAFE_REPO_URL" "$commit_sha" "$DATA_DIR"
    if [[ -n "$VERIFIED_DB" ]]; then
      printf '  restore db:     archive.sqlite (clearing stale -wal/-shm)\n'
    fi
    if [[ -n "$VERIFIED_LIFELOG_DB" ]]; then
      printf '  restore db:     lifelog.sqlite (clearing stale -wal/-shm)\n'
    fi
    if [[ -f "$DEST/memory.bundle" ]]; then
      printf '  restore git:    memory/.git (from memory.bundle)\n'
    fi
    if [[ -d "$DEST/memory" ]]; then
      printf '  restore dir:    memory/\n'
    fi
    for f in "${STATE_FILES[@]}"; do
      if [[ -f "$DEST/$f" && ! -L "$DEST/$f" ]]; then
        printf '  restore file:   %s\n' "$f"
      fi
    done
    return 0
  fi

  if [[ -L "$DATA_DIR" ]]; then
    printf 'agent-memory-backup: refusing symlink DATA_DIR: %s\n' "$DATA_DIR" >&2
    exit 1
  fi
  mkdir -p -- "$DATA_DIR"
  chmod 700 -- "$DATA_DIR"

  create_pre_restore_snapshot
  RESTORE_IN_PROGRESS=1

  # Restore memory/ directory and memory/.git history from memory.bundle atomically.
  if [[ -f "$DEST/memory.bundle" || -d "$DEST/memory" ]]; then
    stage_memory="$(mktemp -d "$DATA_DIR/.memory-restore.XXXXXX")"
    TMP_DIRS+=("$stage_memory")
    chmod 700 -- "$stage_memory"

    if [[ -f "$DEST/memory.bundle" ]]; then
      rm -rf -- "$stage_memory"
      git -c core.symlinks=false clone --quiet "$DEST/memory.bundle" "$stage_memory"
      assert_no_git_symlinks "$stage_memory"
      assert_no_symlinks_in_dir "$stage_memory" 1
      chmod 700 -- "$stage_memory"
      if [[ -d "$stage_memory/.git" ]]; then
        chmod 700 -- "$stage_memory/.git"
      fi
      git -C "$stage_memory" remote remove origin >/dev/null 2>&1 || true
      git -C "$stage_memory" config user.name "agent-memory"
      git -C "$stage_memory" config user.email "agent-memory@local"
    fi

    if [[ -d "$DEST/memory" ]]; then
      rsync -a --no-links --exclude='.git' -- "$DEST/memory/" "$stage_memory/"
    fi

    assert_no_symlinks_in_dir "$stage_memory" 1
    chmod 700 -- "$stage_memory"

    old_memory=""
    if [[ -e "$DATA_DIR/memory" || -L "$DATA_DIR/memory" ]]; then
      old_memory="$DATA_DIR/.memory-old.$$"
      rm -rf -- "$old_memory"
      mv -- "$DATA_DIR/memory" "$old_memory"
    fi
    mv -- "$stage_memory" "$DATA_DIR/memory"
    if [[ -n "$old_memory" && -e "$old_memory" ]]; then
      rm -rf -- "$old_memory"
    fi
  fi

  # Restore whitelisted state files atomically.
  for f in "${STATE_FILES[@]}"; do
    if [[ -f "$DEST/$f" && ! -L "$DEST/$f" ]]; then
      assert_contained "$DEST_REAL" "$DEST/$f"
      if [[ -L "$DATA_DIR/$f" ]]; then
        rm -f -- "$DATA_DIR/$f"
      fi
      tmp_file="$(mktemp "$DATA_DIR/.${f}.restore.XXXXXX")"
      TMP_FILES+=("$tmp_file")
      cp -f -- "$DEST/$f" "$tmp_file"
      chmod 600 -- "$tmp_file"
      mv -f -- "$tmp_file" "$DATA_DIR/$f"
    else
      rm -f -- "$DATA_DIR/$f"
    fi
  done

  # Restore SQLite archive atomically and clear stale WAL/SHM sidecars.
  if [[ -n "$VERIFIED_DB" ]]; then
    if [[ -L "$DATA_DIR/archive.sqlite" ]]; then
      rm -f -- "$DATA_DIR/archive.sqlite"
    fi
    tmp_db="$(mktemp "$DATA_DIR/.archive.sqlite.restore.XXXXXX")"
    TMP_FILES+=("$tmp_db")
    cp -f -- "$VERIFIED_DB" "$tmp_db"
    grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;")
    chmod 600 -- "$tmp_db"
    rm -f -- "$DATA_DIR/archive.sqlite-wal" "$DATA_DIR/archive.sqlite-shm"
    mv -f -- "$tmp_db" "$DATA_DIR/archive.sqlite"
  else
    rm -f -- "$DATA_DIR/archive.sqlite" "$DATA_DIR/archive.sqlite-wal" "$DATA_DIR/archive.sqlite-shm"
  fi

  # Restore optional lifelog.sqlite atomically and clear stale WAL/SHM sidecars.
  if [[ -n "$VERIFIED_LIFELOG_DB" ]]; then
    if [[ -L "$DATA_DIR/lifelog.sqlite" ]]; then
      rm -f -- "$DATA_DIR/lifelog.sqlite"
    fi
    tmp_db="$(mktemp "$DATA_DIR/.lifelog.sqlite.restore.XXXXXX")"
    TMP_FILES+=("$tmp_db")
    cp -f -- "$VERIFIED_LIFELOG_DB" "$tmp_db"
    grep -qx "ok" < <(sqlite3 "$tmp_db" "PRAGMA quick_check;")
    chmod 600 -- "$tmp_db"
    rm -f -- "$DATA_DIR/lifelog.sqlite-wal" "$DATA_DIR/lifelog.sqlite-shm"
    mv -f -- "$tmp_db" "$DATA_DIR/lifelog.sqlite"
  fi

  RESTORE_IN_PROGRESS=0
  printf 'agent-memory-backup: restored snapshot %s into %s (pre-restore copy saved at %s)\n' "$commit_sha" "$DATA_DIR" "$PRE_RESTORE_DIR"
}

# ---------------------------------------------------------------------------
# Main: CLI Parsing & Config Resolution
# ---------------------------------------------------------------------------
COMMAND=""
SHOW_HELP=0
SHOW_STATUS=0
DRY_RUN=0
CLI_CONFIG=""
TARGET_REF=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    backup|verify|restore)
      if [[ -n "$COMMAND" ]]; then
        printf 'agent-memory-backup: unexpected command: %s (already set to %s); run --help for usage\n' "$1" "$COMMAND" >&2
        exit 2
      fi
      COMMAND="$1"
      shift
      ;;
    -h|--help)
      SHOW_HELP=1
      shift
      ;;
    --status)
      SHOW_STATUS=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --config)
      if [[ $# -lt 2 ]]; then
        printf 'agent-memory-backup: --config requires a file path; run --help for usage\n' >&2
        exit 2
      fi
      CLI_CONFIG="$2"
      shift 2
      ;;
    --config=*)
      CLI_CONFIG="${1#*=}"
      shift
      ;;
    --ref)
      if [[ $# -lt 2 ]]; then
        printf 'agent-memory-backup: --ref requires a Git ref; run --help for usage\n' >&2
        exit 2
      fi
      TARGET_REF="$2"
      shift 2
      ;;
    --ref=*)
      TARGET_REF="${1#*=}"
      shift
      ;;
    *)
      printf 'agent-memory-backup: unknown option or argument: %s (run --help for usage)\n' "$1" >&2
      exit 2
      ;;
  esac
done

if (( SHOW_HELP == 1 )); then
  print_usage
  exit 0
fi

# Capture explicit environment variables before loading config file
ENV_REPO_URL="${AGENT_MEMORY_BACKUP_REPO:-}"
ENV_BRANCH="${AGENT_MEMORY_BACKUP_BRANCH:-}"
ENV_SUBDIR="${AGENT_MEMORY_BACKUP_SUBDIR:-}"
ENV_DATA_DIR="${AGENT_MEMORY_DATA_DIR:-}"
ENV_CACHE_DIR="${AGENT_MEMORY_BACKUP_CACHE:-}"
ENV_RETRY_DELAY="${AGENT_MEMORY_BACKUP_RETRY_DELAY:-}"
ENV_BACKUP_LIFELOG="${AGENT_MEMORY_BACKUP_LIFELOG:-}"

CFG_REPO_URL=""
CFG_BRANCH=""
CFG_SUBDIR=""
CFG_DATA_DIR=""
CFG_CACHE_DIR=""
CFG_RETRY_DELAY=""
CFG_BACKUP_LIFELOG=""

if [[ -n "$CLI_CONFIG" ]]; then
  CONFIG_FILE="$(expand_home "$CLI_CONFIG")"
  if [[ ! -f "$CONFIG_FILE" ]]; then
    printf 'agent-memory-backup: config file not found: %s\n' "$CONFIG_FILE" >&2
    exit 1
  fi
else
  CONFIG_FILE="$(expand_home "${AGENT_MEMORY_BACKUP_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/agent-memory-backup/config.env}")"
fi

load_config_file "$CONFIG_FILE"

# Resolve precedence: explicit env var > config file > built-in default
REPO_URL="${ENV_REPO_URL:-${CFG_REPO_URL:-}}"
BRANCH="${ENV_BRANCH:-${CFG_BRANCH:-main}}"
SUBDIR="${ENV_SUBDIR:-${CFG_SUBDIR:-agent-memory}}"
DATA_DIR="$(expand_home "${ENV_DATA_DIR:-${CFG_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/agent-memory}}")"
CACHE_DIR="$(expand_home "${ENV_CACHE_DIR:-${CFG_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/agent-memory-backup}}")"
RETRY_DELAY="${ENV_RETRY_DELAY:-${CFG_RETRY_DELAY:-1}}"
BACKUP_LIFELOG="${ENV_BACKUP_LIFELOG:-${CFG_BACKUP_LIFELOG:-1}}"

REPO_DIR="$CACHE_DIR/repo"
SAFE_REPO_URL=""
if [[ -n "$REPO_URL" ]]; then
  SAFE_REPO_URL="$(redact_url "$REPO_URL")"
fi

if (( SHOW_STATUS == 1 )); then
  print_status
  exit 0
fi

if [[ -z "$COMMAND" ]]; then
  COMMAND="backup"
fi

if [[ -n "$TARGET_REF" && "$COMMAND" == "backup" ]]; then
  printf 'agent-memory-backup: --ref is only supported with verify or restore\n' >&2
  exit 2
fi

if (( DRY_RUN == 1 )) && [[ "$COMMAND" == "verify" ]]; then
  printf 'agent-memory-backup: --dry-run is only supported with backup or restore\n' >&2
  exit 2
fi

validate_inputs

DEST="$REPO_DIR/$SUBDIR"
SCOPE_KEY="$(printf '%s\0%s\0%s' "$REPO_URL" "$BRANCH" "$SUBDIR" | hash_stdin)"
FINGERPRINT_FILE="$CACHE_DIR/fingerprint-${SCOPE_KEY}.state"
REMOTE_HEAD=""

# Non-interactive SSH so systemd/launchd runs fail fast instead of hanging on prompts.
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=15}"

case "$COMMAND" in
  backup)
    cmd_backup
    ;;
  verify)
    cmd_verify
    ;;
  restore)
    cmd_restore
    ;;
esac
