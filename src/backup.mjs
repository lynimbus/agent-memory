/**
 * Native crash-safe local backup and restore for agent-memory.
 * Thin facade preserving all backup/restore exports across common, snapshot, validate, and restore submodules.
 * Uses built-in node:sqlite (DatabaseSync) and the git CLI with zero external npm dependencies.
 *
 * Snapshot layout (<backupsDir>/<snapshotId>/):
 *   - archive.sqlite       (created via VACUUM INTO and verified with PRAGMA quick_check)
 *   - memory/MEMORY.md     (when present)
 *   - memory/INDEX.md      (when present)
 *   - memory.bundle        (Git bundle of memory/.git when commits exist)
 *   - RECENT.md            (when present)
 *   - state.json           (when present)
 *   - manifest.json        (metadata, timestamps, SHA-256 checksums, byte sizes)
 *
 * Format boundary vs. pkgs/agent-memory-backup/agent-memory-backup.sh:
 *   - Native CLI snapshots copy only `memory/MEMORY.md` and `memory/INDEX.md`, store an
 *     uncompressed `archive.sqlite`, and emit `manifest.json` with SHA-256 checksums.
 *   - The standalone shell backup script syncs the entire `memory/` directory via `rsync`,
 *     compresses `archive.sqlite` into `archive.sqlite.zst` (removing the uncompressed DB),
 *     and does not generate `manifest.json`.
 *   - Because of these format differences, directories produced by `agent-memory-backup.sh`
 *     are not directly interchangeable with `agent-memory restore` without manual decompression
 *     and `--force`.
 */

export {
  resolveBackupDir,
  snapshotSqliteDatabase,
  verifySqliteIntegrity,
} from "./backup/common.mjs";
export {
  getBackupStatus,
  listBackups,
  runBackup,
} from "./backup/snapshot.mjs";
export { validateBackupSnapshot } from "./backup/validate.mjs";
export { restoreBackup } from "./backup/restore.mjs";
export { formatBackupTty, formatRestoreTty } from "./backup-format.mjs";
