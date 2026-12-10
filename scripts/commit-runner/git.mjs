import { execFileSync } from "node:child_process";
import { resolveGitBinary } from "../issue-scanner/github.mjs";
import { GIT_TIMEOUT_MS } from "./constants.mjs";

/**
 * @param {string} message
 * @param {string} reasonCode
 */
export function commitRunnerError(message, reasonCode) {
  const error = new Error(message);
  error.reasonCode = reasonCode;
  return error;
}

/**
 * Run Git with a fixed argv and no shell. `GIT_TERMINAL_PROMPT=0` guarantees a
 * missing credential or identity fails fast instead of blocking on a prompt.
 * Output is returned untrimmed so NUL-separated records stay intact.
 * @param {string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} options
 */
export function gitRaw(args, options) {
  const env = options.env ?? process.env;
  const git = resolveGitBinary(env);
  try {
    return execFileSync(git, args, {
      cwd: options.cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (error) {
    throw commitRunnerError(error instanceof Error ? error.message : String(error), "git-command-failed");
  }
}

/**
 * @param {string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} options
 */
export function gitText(args, options) {
  return String(gitRaw(args, options)).trim();
}

/**
 * @param {string} text
 */
export function splitNul(text) {
  return String(text)
    .split("\u0000")
    .filter((record) => record.length > 0);
}
