import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isInside } from "../codex-runner/worktree.mjs";
import { resolveGitBinary } from "../issue-scanner/github.mjs";
import { DIFF_BUDGET } from "./constants.mjs";
import { DELETED_CONTENT_MARKER } from "./digest.mjs";
import { isProtectedPath, isSecretLikeFile, normalizeRepoRelativePath } from "./protected-paths.mjs";
import { assertSafeSymlink } from "./symlink.mjs";
import { assertTrustedGeneratedDirectoryRootSafe, isTrustedGeneratedPath, trustedGeneratedPathPolicy } from "../path-security/generated-paths.mjs";

export const GITLINK_MODE = "160000";
export const DELETED_MODE = "000000";
export const SYMLINK_MODE = "120000";
export const REGULAR_FILE_MODE = "100644";
export const EXECUTABLE_FILE_MODE = "100755";
const BINARY_SNIFF_BYTES = 8000;

/**
 * @param {string} message
 * @param {string} reasonCode
 */
export function policyError(message, reasonCode) {
  const error = new Error(message);
  error.reasonCode = reasonCode;
  return error;
}

/**
 * Untrimmed git output. Trimming would corrupt NUL-separated records whose
 * final path ends in whitespace.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string }} options
 */
function defaultGitText(command, args, options) {
  return execFileSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
}

/**
 * @param {string} text
 */
function splitNul(text) {
  return String(text)
    .split("\u0000")
    .filter((record) => record.length > 0);
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

/**
 * @param {string} status
 */
function changeTypeForStatus(status) {
  if (status === "A") return "added";
  if (status === "D") return "deleted";
  if (status === "M" || status === "T") return "modified";
  if (status === "U") throw policyError("Worktree has unmerged paths", "git-command-failed");
  throw policyError(`Unsupported diff status: ${status}`, "git-command-failed");
}

/**
 * @param {Buffer} content
 */
function isBinaryContent(content) {
  return content.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/**
 * @param {Buffer} content
 */
function countTextLines(content) {
  if (content.length === 0) return 0;
  let lines = 0;
  for (const byte of content) {
    if (byte === 0x0a) lines += 1;
  }
  if (content[content.length - 1] !== 0x0a) lines += 1;
  return lines;
}

/**
 * @param {string} worktreeReal
 * @param {string} relPath
 */
function resolveInsideWorktree(worktreeReal, relPath) {
  const absolute = path.resolve(worktreeReal, relPath);
  if (!isInside(absolute, worktreeReal)) {
    throw policyError("Change resolves outside the repository", "change-outside-repository");
  }
  const parent = path.dirname(absolute);
  let parentReal;
  try {
    parentReal = realpath(parent);
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "ENOENT") return absolute;
    throw error;
  }
  if (!isInside(parentReal, worktreeReal)) {
    throw policyError("Change parent directory resolves outside the repository", "change-outside-repository");
  }
  return absolute;
}

/**
 * Describe an existing worktree entry for the change set.
 * @param {{ worktreeReal: string, relPath: string, maxFileBytes: number }} options
 */
function describeExistingEntry(options) {
  const absolute = resolveInsideWorktree(options.worktreeReal, options.relPath);
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "ENOENT") {
      throw policyError("Changed file disappeared during inspection", "git-command-failed");
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    assertSafeSymlink(absolute, options.worktreeReal);
    const target = Buffer.from(fs.readlinkSync(absolute), "utf8");
    return {
      mode: SYMLINK_MODE,
      size: target.length,
      contentSha256: createHash("sha256").update(target).digest("hex"),
      content: target,
      isSymlink: true,
    };
  }
  if (stat.isDirectory()) {
    throw policyError("Changed path is a directory", "submodule-change-detected");
  }
  if (!stat.isFile()) {
    throw policyError("Changed path is not a regular file", "change-outside-repository");
  }
  if (stat.size > options.maxFileBytes) {
    throw policyError("Changed file exceeds the maximum file size", "diff-budget-exceeded");
  }
  const content = fs.readFileSync(absolute);
  const executable = (stat.mode & 0o111) !== 0;
  return {
    mode: executable ? EXECUTABLE_FILE_MODE : REGULAR_FILE_MODE,
    size: content.length,
    contentSha256: createHash("sha256").update(content).digest("hex"),
    content,
    isSymlink: false,
  };
}

/**
 * Inspect the worktree change set produced by Codex.
 * Throws a policy error carrying `reasonCode` on the first violation.
 * @param {{
 *   worktreePath: string,
 *   projectProtectedPaths?: readonly string[],
 *   budget?: typeof DIFF_BUDGET,
 *   execText?: typeof defaultGitText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function inspectWorkspaceChanges(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultGitText;
  const budget = options.budget ?? DIFF_BUDGET;
  const projectProtectedPaths = options.projectProtectedPaths ?? [];
  const git = resolveGitBinary(env);
  const worktreeReal = realpath(options.worktreePath);
  const generatedPolicy = trustedGeneratedPathPolicy(worktreeReal);
  const run = (args) => {
    try {
      return execText(git, args, { cwd: worktreeReal });
    } catch (error) {
      throw policyError(error instanceof Error ? error.message : String(error), "git-command-failed");
    }
  };

  if (splitNul(run(["ls-files", "-u", "-z"])).length > 0) {
    throw policyError("Worktree has unmerged paths", "git-command-failed");
  }

  /** @type {Map<string, string>} */
  const indexModes = new Map();
  for (const record of splitNul(run(["ls-files", "-s", "-z"]))) {
    const separator = record.indexOf("\t");
    if (separator < 0) continue;
    const mode = record.slice(0, 6);
    indexModes.set(record.slice(separator + 1), mode);
  }

  /** @type {Map<string, { added: number, deleted: number }>} */
  const numstat = new Map();
  for (const record of splitNul(run(["diff", "--numstat", "-z", "--no-renames", "HEAD", "--"]))) {
    const fields = record.split("\t");
    if (fields.length < 3) continue;
    const added = fields[0] === "-" ? 0 : Number(fields[0]);
    const deleted = fields[1] === "-" ? 0 : Number(fields[1]);
    numstat.set(fields.slice(2).join("\t"), {
      added: Number.isFinite(added) ? added : 0,
      deleted: Number.isFinite(deleted) ? deleted : 0,
    });
  }

  /** @type {{ relPath: string, changeType: string }[]} */
  const candidates = [];
  const nameStatus = splitNul(run(["diff", "--name-status", "-z", "--no-renames", "HEAD", "--"]));
  for (let index = 0; index + 1 < nameStatus.length; index += 2) {
    const status = nameStatus[index].trim().charAt(0);
    candidates.push({
      relPath: normalizeRepoRelativePath(nameStatus[index + 1]),
      changeType: changeTypeForStatus(status),
    });
  }
  for (const record of splitNul(run(["ls-files", "--others", "--exclude-standard", "-z"]))) {
    if (record.endsWith("/")) {
      throw policyError("Untracked embedded repository detected", "submodule-change-detected");
    }
    candidates.push({ relPath: normalizeRepoRelativePath(record), changeType: "added" });
  }

  const entries = [];
  const seen = new Set();
  let addedLines = 0;
  let deletedLines = 0;

  for (const candidate of candidates) {
    const { relPath, changeType } = candidate;
    if (seen.has(relPath)) continue;
    seen.add(relPath);

    if (isTrustedGeneratedPath(relPath, generatedPolicy)) {
      const rootName = relPath.split("/")[0];
      assertTrustedGeneratedDirectoryRootSafe(worktreeReal, path.join(worktreeReal, rootName));
      continue;
    }

    if (relPath === ".git" || relPath.startsWith(".git/")) {
      throw policyError("Change touches Git internals", "protected-path-changed");
    }
    if (indexModes.get(relPath) === GITLINK_MODE) {
      throw policyError("Submodule change detected", "submodule-change-detected");
    }
    if (isProtectedPath(relPath, projectProtectedPaths)) {
      throw policyError("Change touches a protected path", "protected-path-changed");
    }
    if (changeType === "added" && isSecretLikeFile(relPath)) {
      throw policyError("Change adds a secret-like file", "secret-like-file-added");
    }

    if (changeType === "deleted") {
      resolveInsideWorktree(worktreeReal, relPath);
      entries.push({
        path: relPath,
        changeType,
        mode: DELETED_MODE,
        size: 0,
        contentSha256: DELETED_CONTENT_MARKER,
      });
      deletedLines += numstat.get(relPath)?.deleted ?? 0;
      continue;
    }

    const described = describeExistingEntry({ worktreeReal, relPath, maxFileBytes: budget.maxFileBytes });
    entries.push({
      path: relPath,
      changeType,
      mode: described.mode,
      size: described.size,
      contentSha256: described.contentSha256,
    });

    const tracked = numstat.get(relPath);
    if (tracked) {
      addedLines += tracked.added;
      deletedLines += tracked.deleted;
      continue;
    }
    if (described.isSymlink) {
      addedLines += described.size > 0 ? 1 : 0;
      continue;
    }
    if (!isBinaryContent(described.content)) {
      addedLines += countTextLines(described.content);
    }
  }

  const changedFileCount = entries.length;
  if (changedFileCount > budget.maxChangedFiles) {
    throw policyError("Changed file count exceeds the diff budget", "diff-budget-exceeded");
  }
  if (addedLines > budget.maxAddedLines) {
    throw policyError("Added line count exceeds the diff budget", "diff-budget-exceeded");
  }
  if (deletedLines > budget.maxDeletedLines) {
    throw policyError("Deleted line count exceeds the diff budget", "diff-budget-exceeded");
  }

  return { entries, changedFileCount, addedLines, deletedLines };
}
