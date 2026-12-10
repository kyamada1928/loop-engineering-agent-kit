import fs from "node:fs";
import path from "node:path";
import {
  createWorktree,
  isInside,
  removeWorktree,
  sanitizeRepoSlug,
  validateWorktree,
  validateWorktreeRoot,
} from "../codex-runner/worktree.mjs";
import { RUN_ID_PATTERN } from "./constants.mjs";

export { createWorktree, isInside, removeWorktree, sanitizeRepoSlug, validateWorktree, validateWorktreeRoot };

/**
 * Write worktrees live under a `write/` segment so they never collide with the
 * M-8/M-10 read-only worktree layout.
 * @param {string} root
 * @param {string} githubRepo
 * @param {number} issueNumber
 * @param {string} runId
 */
export function plannedWriteWorktreePath(root, githubRepo, issueNumber, runId) {
  if (!path.isAbsolute(root)) throw new Error("Worktree root must be absolute");
  if (!Number.isInteger(issueNumber) || issueNumber < 1) throw new Error("Issue number must be a positive integer");
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId) || runId === "." || runId === "..") {
    throw new Error("Run id is not a safe path segment");
  }
  const target = path.join(root, sanitizeRepoSlug(githubRepo), "write", `issue-${issueNumber}`, runId);
  if (!isInside(target, root)) throw new Error("Generated write worktree path escaped the worktree root");
  return target;
}

/**
 * Create the parent chain for a planned write worktree with owner-only permissions,
 * rejecting symlinked components. The leaf is left for `git worktree add`.
 * @param {string} worktreePath
 * @param {string} root
 */
export function ensureWriteWorktreeParent(worktreePath, root) {
  if (!isInside(worktreePath, root)) throw new Error("Write worktree path escaped the worktree root");
  const parent = path.dirname(worktreePath);
  const segments = path.relative(root, parent).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!fs.existsSync(current)) {
      fs.mkdirSync(current, { mode: 0o700 });
      continue;
    }
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error("Write worktree parent must not be a symlink");
    if (!stat.isDirectory()) throw new Error("Write worktree parent must be a directory");
  }
  return parent;
}
