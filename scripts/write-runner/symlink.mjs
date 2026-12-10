import fs from "node:fs";
import path from "node:path";
import { isInside } from "../codex-runner/worktree.mjs";
import { assertTrustedGeneratedDirectoryRootSafe, isTrustedGeneratedDirectoryEntry, trustedGeneratedPathPolicy } from "../path-security/generated-paths.mjs";

const MAX_ENTRIES = 200_000;

/**
 * @param {string} message
 * @param {string} reasonCode
 */
function symlinkError(message, reasonCode) {
  const error = new Error(message);
  error.reasonCode = reasonCode;
  return error;
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

/**
 * Validate a single symlink without following it.
 * @param {string} absolutePath
 * @param {string} worktreeReal
 */
export function assertSafeSymlink(absolutePath, worktreeReal) {
  const target = fs.readlinkSync(absolutePath);
  if (path.isAbsolute(target)) {
    throw symlinkError("Symlink target must be relative", "symlink-escape-detected");
  }
  const resolved = path.resolve(path.dirname(absolutePath), target);
  if (!isInside(resolved, worktreeReal)) {
    throw symlinkError("Symlink target resolves outside the worktree", "symlink-escape-detected");
  }
  let real;
  try {
    real = realpath(absolutePath);
  } catch (error) {
    const code = error && /** @type {{ code?: string }} */ (error).code;
    if (code === "ELOOP") throw symlinkError("Symlink loop detected", "symlink-escape-detected");
    if (code === "ENOENT") throw symlinkError("Symlink target does not exist", "symlink-escape-detected");
    throw error;
  }
  if (!isInside(real, worktreeReal)) {
    throw symlinkError("Symlink resolves outside the worktree", "symlink-escape-detected");
  }
  return { target, real };
}

/**
 * Classify one symlink without following it into the filesystem.
 * @param {string} absolutePath
 * @param {string} worktreeReal
 * @returns {"absolute-target" | "outside-worktree" | "loop" | "broken" | null}
 */
function classifySymlink(absolutePath, worktreeReal) {
  const target = fs.readlinkSync(absolutePath);
  if (path.isAbsolute(target)) return "absolute-target";
  if (!isInside(path.resolve(path.dirname(absolutePath), target), worktreeReal)) return "outside-worktree";
  let real;
  try {
    real = realpath(absolutePath);
  } catch (error) {
    const code = error && /** @type {{ code?: string }} */ (error).code;
    if (code === "ELOOP") return "loop";
    if (code === "ENOENT") return "broken";
    throw error;
  }
  return isInside(real, worktreeReal) ? null : "outside-worktree";
}

/**
 * Walk the worktree and report every unsafe symlink.
 * `.git` is skipped: it is Git metadata, never a change target. Reported paths
 * are worktree-relative so no absolute path can leak into logs or claims.
 * @param {string} worktreePath
 * @returns {{
 *   ok: boolean,
 *   reasonCode: string | null,
 *   symlinkCount: number,
 *   inspected: number,
 *   violations: { path: string, kind: string }[],
 * }}
 */
export function scanWorktreeSymlinks(worktreePath) {
  const worktreeReal = realpath(worktreePath);
  const generatedPolicy = trustedGeneratedPathPolicy(worktreeReal);
  const stack = [worktreeReal];
  const violations = [];
  let inspected = 0;
  let symlinkCount = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      inspected += 1;
      if (inspected > MAX_ENTRIES) {
        throw symlinkError("Worktree contains too many entries to inspect", "symlink-escape-detected");
      }
      if (entry.name === ".git") continue;
      const absolutePath = path.join(current, entry.name);
      if (entry.isDirectory() && isTrustedGeneratedDirectoryEntry(entry.name, generatedPolicy)) {
        assertTrustedGeneratedDirectoryRootSafe(worktreeReal, absolutePath);
        continue;
      }
      if (entry.isSymbolicLink()) {
        symlinkCount += 1;
        const kind = classifySymlink(absolutePath, worktreeReal);
        if (kind) {
          violations.push({ path: path.relative(worktreeReal, absolutePath).split(path.sep).join("/"), kind });
        }
        continue;
      }
      if (entry.isDirectory()) stack.push(absolutePath);
    }
  }
  violations.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return {
    ok: violations.length === 0,
    reasonCode: violations.length === 0 ? null : "symlink-escape-detected",
    symlinkCount,
    inspected,
    violations,
  };
}

/**
 * Fail-closed wrapper used by the runner.
 * @param {string} worktreePath
 */
export function assertNoUnsafeSymlinks(worktreePath) {
  const result = scanWorktreeSymlinks(worktreePath);
  if (!result.ok) {
    throw symlinkError("Worktree contains unsafe symlinks", result.reasonCode);
  }
  return { symlinkCount: result.symlinkCount, inspected: result.inspected };
}
