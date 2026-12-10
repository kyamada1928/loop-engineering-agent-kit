import fs from "node:fs";
import path from "node:path";
import { execText } from "./process.mjs";

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

export function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function validateWorktreeRoot(env, sourceRepo, allowedReposText) {
  const value = env.AGENT_KIT_WORKTREE_ROOT;
  if (!value) throw new Error("AGENT_KIT_WORKTREE_ROOT is required");
  if (!path.isAbsolute(value)) throw new Error("AGENT_KIT_WORKTREE_ROOT must be absolute");
  const sourceReal = realpath(sourceRepo);
  try {
    if (fs.lstatSync(value).isSymbolicLink()) throw new Error("AGENT_KIT_WORKTREE_ROOT must not be a symlink");
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  if (fs.existsSync(value)) {
    const before = fs.lstatSync(value);
    if (!before.isDirectory()) throw new Error("AGENT_KIT_WORKTREE_ROOT must be a directory");
    const real = realpath(value);
    rejectContained(real, sourceReal, allowedReposText);
    return real;
  }
  const parent = path.dirname(value);
  const parentReal = realpath(parent);
  rejectContained(path.resolve(parentReal, path.basename(value)), sourceReal, allowedReposText);
  fs.mkdirSync(value, { recursive: true, mode: 0o700 });
  const after = fs.lstatSync(value);
  if (after.isSymbolicLink()) throw new Error("AGENT_KIT_WORKTREE_ROOT must not be a symlink");
  return realpath(value);
}

function rejectContained(candidate, sourceReal, allowedReposText = "") {
  if (isInside(candidate, sourceReal)) throw new Error("AGENT_KIT_WORKTREE_ROOT must not be inside the source repository");
  for (const entry of allowedReposText.split(path.delimiter).filter(Boolean)) {
    if (path.isAbsolute(entry) && fs.existsSync(entry) && isInside(candidate, realpath(entry))) {
      throw new Error("AGENT_KIT_WORKTREE_ROOT must not be inside an allowlisted repository");
    }
  }
}

export function sanitizeRepoSlug(githubRepo) {
  return githubRepo
    .split("/")
    .map((part) => {
      const sanitized = part.replace(/[^A-Za-z0-9._-]/g, "-");
      return sanitized.replace(/\.+/g, ".");
    })
    .map((part) => (part === "." || part === ".." || part.length === 0 ? "-" : part))
    .join("--");
}

export function plannedWorktreePath(root, githubRepo, issueNumber, runId) {
  const target = path.join(root, sanitizeRepoSlug(githubRepo), `issue-${issueNumber}`, runId);
  if (!isInside(target, root)) throw new Error("Generated worktree path escaped the worktree root");
  return target;
}

export function createWorktree(sourceRepo, worktreePath, defaultBranch) {
  if (fs.existsSync(worktreePath)) throw new Error("Generated worktree path already exists");
  execText("git", ["worktree", "add", "--detach", worktreePath, `origin/${defaultBranch}`], { cwd: sourceRepo });
}

export function validateWorktree(sourceRepo, worktreePath, defaultBranch, sourceCommit) {
  const inside = execText("git", ["rev-parse", "--is-inside-work-tree"], { cwd: worktreePath });
  if (inside !== "true") throw new Error("Worktree is not a Git repository");
  const head = execText("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
  const expected = sourceCommit || execText("git", ["rev-parse", "--verify", `origin/${defaultBranch}`], { cwd: sourceRepo });
  if (head !== expected) throw new Error("Worktree HEAD does not match origin/default branch");
  const dirty = execText("git", ["status", "--porcelain"], { cwd: worktreePath });
  if (dirty) throw new Error("Worktree is not clean");
  const branch = execText("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: worktreePath });
  if (branch !== "HEAD") throw new Error("Worktree must use detached HEAD");
  if (!fs.existsSync(path.join(worktreePath, "AGENTS.md"))) throw new Error("AGENTS.md is required in worktree");
  if (!fs.existsSync(path.join(worktreePath, ".agent-kit.yml"))) throw new Error(".agent-kit.yml is required in worktree");
  return head;
}

export function removeWorktree(sourceRepo, worktreePath, metadata, root) {
  if (metadata.worktreePath !== worktreePath || !metadata.runId) {
    return { cleanupResult: "preserved", preservedForInspection: true };
  }
  const real = realpath(worktreePath);
  if (!isInside(real, root)) return { cleanupResult: "preserved", preservedForInspection: true };
  const dirty = execText("git", ["status", "--porcelain"], { cwd: worktreePath });
  if (dirty) return { cleanupResult: "preserved-dirty", preservedForInspection: true };
  try {
    execText("git", ["worktree", "remove", worktreePath], { cwd: sourceRepo });
    return { cleanupResult: "removed", preservedForInspection: false };
  } catch {
    return { cleanupResult: "preserved-remove-failed", preservedForInspection: true };
  }
}
