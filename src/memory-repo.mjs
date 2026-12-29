/**
 * Git-versioned memory repository management for MEMORY.md (L0) and INDEX.md (L1):
 * repo initialization, commits, commit history, rollback preview/execution, and file reads.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { safeChmodSync, sanitizeSingleLine } from "./utils.mjs";

const MEMORY_REPO_FILES = ["MEMORY.md", "INDEX.md"];

function runGitRaw(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runGit(repoDir, args) {
  return runGitRaw(repoDir, args).trim();
}

export function ensureMemoryRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  safeChmodSync(repoDir, 0o700);
  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(gitDir)) {
    runGit(repoDir, ["init", "-q"]);
    runGit(repoDir, ["config", "user.name", "agent-memory"]);
    runGit(repoDir, ["config", "user.email", "agent-memory@local"]);
  }
  safeChmodSync(gitDir, 0o700);
}

export function commitMemoryRepo(repoDir, message) {
  ensureMemoryRepo(repoDir);
  const status = runGit(repoDir, ["status", "--porcelain"]);
  if (!status) {
    return { committed: false, head: getHeadCommit(repoDir) };
  }
  runGit(repoDir, ["add", ...MEMORY_REPO_FILES]);
  runGit(repoDir, ["commit", "-q", "-m", sanitizeSingleLine(message || "memory(dream): update")]);
  return { committed: true, head: getHeadCommit(repoDir) };
}

export function getHeadCommit(repoDir) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return null;
  try {
    return runGit(repoDir, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
}

export function getLatestCommitTimestampMs(repoDir) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return null;
  try {
    const out = runGit(repoDir, ["log", "-1", "--format=%ct"]);
    if (!out) return null;
    const sec = Number(out);
    return Number.isFinite(sec) ? sec * 1000 : null;
  } catch {
    return null;
  }
}

export function getHistory(repoDir, { limit = 15 } = {}) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return [];
  try {
    const out = runGit(repoDir, ["log", `-n`, String(limit), "--format=%H\t%h\t%aI\t%s"]);
    if (!out) return [];
    return out.split("\n").map((line) => {
      const [hash, shortHash, date, subject] = line.split("\t");
      return { hash, shortHash, date, subject };
    });
  } catch {
    return [];
  }
}

function resolveRollbackCommit(repoDir, commitRef) {
  const ref = String(commitRef ?? "").trim();
  if (!ref || ref.startsWith("-")) {
    throw new Error(
      `Invalid rollback commit reference${ref ? ` "${ref}"` : ""}. Run \`agent-memory history\` to list available commits.`,
    );
  }

  const gitDir = path.join(repoDir, ".git");
  if (!fs.existsSync(gitDir)) {
    throw new Error(
      `No memory history found (missing ${gitDir}); cannot rollback to "${ref}". Run \`agent-memory history\` to list available commits.`,
    );
  }

  let resolvedHash;
  try {
    resolvedHash = runGit(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    throw new Error(
      `Invalid rollback commit reference "${ref}": commit not found in memory repository. Run \`agent-memory history\` to list available commits.`,
    );
  }

  let files = [];
  try {
    const listed = runGit(repoDir, ["ls-tree", "--name-only", resolvedHash, "--", ...MEMORY_REPO_FILES]);
    files = listed
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => MEMORY_REPO_FILES.includes(s));
  } catch {
    throw new Error(
      `Unable to inspect commit "${ref}" in memory repository. Run \`agent-memory history\` to list available commits.`,
    );
  }

  if (files.length === 0) {
    throw new Error(
      `Invalid rollback commit reference "${ref}": commit does not contain MEMORY.md or INDEX.md. Run \`agent-memory history\` to list available commits.`,
    );
  }

  let commit = { hash: resolvedHash, shortHash: resolvedHash.slice(0, 7), date: null, subject: "" };
  try {
    const metaLine = runGit(repoDir, ["show", "-s", "--format=%H\t%h\t%aI\t%s", resolvedHash]);
    const [hash, shortHash, date, subject] = metaLine.split("\t");
    if (hash) {
      commit = { hash, shortHash: shortHash || hash.slice(0, 7), date: date || null, subject: subject || "" };
    }
  } catch {
    // Keep fallback commit metadata derived from resolvedHash
  }

  return { ref, commit, files };
}

/**
 * Computes an unordered multiset line difference using `curCounts` rather than
 * an ordered/positional line diff. Line reorderings without content changes
 * report 0 addedLines/removedLines; counts reflect net line-frequency deltas.
 */
function summarizeTextDiff(currentText, targetText) {
  const cur = String(currentText ?? "");
  const tgt = String(targetText ?? "");
  const changed = cur !== tgt;
  const curTrim = cur.trim();
  const tgtTrim = tgt.trim();

  if (!changed) {
    return {
      changed: false,
      currentChars: curTrim.length,
      targetChars: tgtTrim.length,
      charDelta: 0,
      addedLines: 0,
      removedLines: 0,
    };
  }

  const curLines = curTrim ? curTrim.split(/\r?\n/) : [];
  const tgtLines = tgtTrim ? tgtTrim.split(/\r?\n/) : [];
  const curCounts = new Map();
  for (const line of curLines) {
    curCounts.set(line, (curCounts.get(line) || 0) + 1);
  }
  let addedLines = 0;
  for (const line of tgtLines) {
    const remaining = curCounts.get(line) || 0;
    if (remaining > 0) {
      curCounts.set(line, remaining - 1);
    } else {
      addedLines += 1;
    }
  }
  let removedLines = 0;
  for (const remaining of curCounts.values()) {
    removedLines += remaining;
  }

  return {
    changed: true,
    currentChars: curTrim.length,
    targetChars: tgtTrim.length,
    charDelta: tgtTrim.length - curTrim.length,
    addedLines,
    removedLines,
  };
}

export function previewRollbackMemory(repoDir, commitRef) {
  const resolved = resolveRollbackCommit(repoDir, commitRef);
  const fileSummaries = {};
  const restoredRaw = {};

  for (const name of MEMORY_REPO_FILES) {
    const diskPath = path.join(repoDir, name);
    const currentRaw = fs.existsSync(diskPath) ? fs.readFileSync(diskPath, "utf8") : "";
    const presentInCommit = resolved.files.includes(name);
    let targetRaw = currentRaw;
    if (presentInCommit) {
      try {
        targetRaw = runGitRaw(repoDir, ["show", `${resolved.commit.hash}:${name}`]);
      } catch {
        throw new Error(
          `Failed to read ${name} from commit "${resolved.ref}". Run \`agent-memory history\` to choose a valid memory commit.`,
        );
      }
    }
    restoredRaw[name] = targetRaw;
    fileSummaries[name] = {
      presentInCommit,
      ...summarizeTextDiff(currentRaw, targetRaw),
    };
  }

  return {
    dryRun: true,
    ref: resolved.ref,
    commit: resolved.commit,
    files: resolved.files,
    memory: {
      changed: Object.values(fileSummaries).some((f) => f.changed),
      files: fileSummaries,
    },
    restoredContent: {
      memoryMd: restoredRaw["MEMORY.md"].trim(),
      indexMd: restoredRaw["INDEX.md"].trim(),
    },
  };
}

export function rollbackMemory(repoDir, commitRef) {
  const resolved = resolveRollbackCommit(repoDir, commitRef);
  ensureMemoryRepo(repoDir);

  try {
    runGit(repoDir, ["checkout", resolved.commit.hash, "--", ...resolved.files]);
  } catch {
    throw new Error(
      `Failed to restore ${resolved.files.join(" and ")} from commit "${resolved.ref}". Run \`agent-memory history\` to choose a valid memory commit.`,
    );
  }

  for (const name of resolved.files) {
    safeChmodSync(path.join(repoDir, name), 0o600);
  }

  try {
    return commitMemoryRepo(repoDir, `memory(rollback): restore to ${resolved.ref}`);
  } catch {
    throw new Error(
      `Failed to commit rollback to "${resolved.ref}". Run \`agent-memory history\` to inspect memory repository state.`,
    );
  }
}

export function readCurrentMemory(cfg) {
  const memoryMd = fs.existsSync(cfg.memoryMdPath) ? fs.readFileSync(cfg.memoryMdPath, "utf8").trim() : "";
  const indexMd = fs.existsSync(cfg.indexMdPath) ? fs.readFileSync(cfg.indexMdPath, "utf8").trim() : "";
  return { memoryMd, indexMd };
}
