import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInside } from "../codex-runner/worktree.mjs";

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

export function kitRepositoryRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

/**
 * Validate AGENT_KIT_STATE_ROOT. Never logs the path.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ sourceRepo: string, allowedReposText?: string, kitRoot?: string }} options
 */
export function validateStateRoot(env, options) {
  const value = env.AGENT_KIT_STATE_ROOT;
  if (value == null || value === "") throw new Error("AGENT_KIT_STATE_ROOT is required");
  if (typeof value !== "string") throw new Error("AGENT_KIT_STATE_ROOT must be a string");
  if (!path.isAbsolute(value)) throw new Error("AGENT_KIT_STATE_ROOT must be absolute");

  const sourceReal = realpath(options.sourceRepo);
  const kitReal = realpath(options.kitRoot ?? kitRepositoryRoot());
  const allowedText = options.allowedReposText ?? env.AGENT_KIT_ALLOWED_REPOS ?? "";

  try {
    if (fs.lstatSync(value).isSymbolicLink()) throw new Error("AGENT_KIT_STATE_ROOT must not be a symlink");
  } catch (error) {
    if (!error || /** @type {{ code?: string }} */ (error).code !== "ENOENT") throw error;
  }

  if (fs.existsSync(value)) {
    const before = fs.lstatSync(value);
    if (before.isSymbolicLink()) throw new Error("AGENT_KIT_STATE_ROOT must not be a symlink");
    if (!before.isDirectory()) throw new Error("AGENT_KIT_STATE_ROOT must be a directory");
    const real = realpath(value);
    rejectContained(real, sourceReal, kitReal, allowedText);
    preferOwnerOnly(real);
    return real;
  }

  const parent = path.dirname(value);
  if (!fs.existsSync(parent)) throw new Error("AGENT_KIT_STATE_ROOT parent directory does not exist");
  if (fs.lstatSync(parent).isSymbolicLink()) throw new Error("AGENT_KIT_STATE_ROOT parent must not be a symlink");
  const parentReal = realpath(parent);
  const planned = path.resolve(parentReal, path.basename(value));
  rejectContained(planned, sourceReal, kitReal, allowedText);
  fs.mkdirSync(value, { recursive: true, mode: 0o700 });
  const after = fs.lstatSync(value);
  if (after.isSymbolicLink()) throw new Error("AGENT_KIT_STATE_ROOT must not be a symlink");
  if (!after.isDirectory()) throw new Error("AGENT_KIT_STATE_ROOT must be a directory");
  const real = realpath(value);
  rejectContained(real, sourceReal, kitReal, allowedText);
  preferOwnerOnly(real);
  return real;
}

function rejectContained(candidate, sourceReal, kitReal, allowedReposText) {
  if (isInside(candidate, sourceReal)) {
    throw new Error("AGENT_KIT_STATE_ROOT must not be inside the source repository");
  }
  if (isInside(candidate, kitReal)) {
    throw new Error("AGENT_KIT_STATE_ROOT must not be inside the koki-agent-kit repository");
  }
  for (const entry of String(allowedReposText)
    .split(path.delimiter)
    .filter(Boolean)) {
    if (!path.isAbsolute(entry) || !fs.existsSync(entry)) continue;
    if (isInside(candidate, realpath(entry))) {
      throw new Error("AGENT_KIT_STATE_ROOT must not be inside an allowlisted repository");
    }
  }
}

function preferOwnerOnly(dir) {
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort; some filesystems reject chmod.
  }
}

/**
 * @param {string} stateRoot
 */
export function locksDir(stateRoot) {
  return path.join(stateRoot, "locks");
}

/**
 * @param {string} stateRoot
 */
export function claimsDir(stateRoot) {
  return path.join(stateRoot, "claims");
}

/**
 * M-11 write claims live in a separate tree so read-only claims are never overwritten.
 * @param {string} stateRoot
 */
export function writeClaimsDir(stateRoot) {
  return path.join(stateRoot, "write-claims");
}
