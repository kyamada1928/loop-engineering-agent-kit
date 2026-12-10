import { spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { isInside } from "../codex-runner/worktree.mjs";
import {
  VERIFICATION_ALLOWED_BASENAMES,
  VERIFICATION_COMMAND_TIMEOUT_MS,
  VERIFICATION_CONFIG_KEY,
  VERIFICATION_ENV_PASSTHROUGH,
  VERIFICATION_ID_PATTERN,
  VERIFICATION_MAX_ARGS,
  VERIFICATION_MAX_ARG_LENGTH,
  VERIFICATION_MAX_COMMANDS,
  VERIFICATION_MAX_ID_LENGTH,
  VERIFICATION_OUTPUT_MAX_BYTES,
  VERIFICATION_TOTAL_TIMEOUT_MS,
} from "./constants.mjs";
import { commitRunnerError } from "./git.mjs";

export const VERIFICATION_RETAINED_OUTPUT_MAX_BYTES = VERIFICATION_OUTPUT_MAX_BYTES;
export const VERIFICATION_ENV_CONFIG_KEY = "verificationEnvironment";

/**
 * @param {string} message
 */
function missing(message) {
  return commitRunnerError(message, "verification-command-missing");
}

/**
 * @param {string} message
 */
function invalid(message) {
  // A malformed verification block is a project configuration error, not a
  // silent "nothing to run": treat it exactly like a missing command.
  return missing(message);
}

function environmentError(message) {
  const error = commitRunnerError(message, "verification-environment-missing");
  error.reasonCode = "verification-environment-missing";
  return error;
}

/**
 * Validate one `argv[0]`.
 *
 * Either a bare allowlisted basename resolved through PATH, or a repository-local
 * executable path that resolves inside the worktree. Paths outside the worktree
 * are rejected, so project config can never point the runner at an arbitrary
 * interpreter or shell.
 * @param {string} executable
 * @param {string} worktreeReal
 */
export function assertAllowedExecutable(executable, worktreeReal) {
  if (path.isAbsolute(executable) || executable.startsWith("./")) {
    const candidate = path.isAbsolute(executable) ? executable : path.resolve(worktreeReal, executable);
    let real;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      throw invalid("verificationCommands executable does not exist");
    }
    if (!isInside(real, worktreeReal)) {
      throw invalid("verificationCommands executable must be inside the worktree");
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw invalid("verificationCommands executable must be a regular file");
    if ((stat.mode & 0o111) === 0) throw invalid("verificationCommands executable must be executable");
    return executable;
  }
  if (executable.includes("/") || executable.includes(path.sep)) {
    throw invalid("verificationCommands executable must be an allowlisted name or a worktree-local path");
  }
  if (!VERIFICATION_ALLOWED_BASENAMES.includes(executable)) {
    throw invalid("verificationCommands executable is not allowlisted");
  }
  return executable;
}

/**
 * @param {unknown} entry
 * @param {string} worktreeReal
 */
function assertCommand(entry, worktreeReal) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw invalid("verificationCommands entries must be mappings");
  }
  const record = /** @type {Record<string, unknown>} */ (entry);
  for (const key of Object.keys(record)) {
    if (key !== "id" && key !== "argv") throw invalid(`Unknown verificationCommands field: ${key}`);
  }
  const { id, argv } = record;
  if (typeof id !== "string" || id.length === 0 || id.length > VERIFICATION_MAX_ID_LENGTH) {
    throw invalid("verificationCommands id must be a short non-empty string");
  }
  if (!VERIFICATION_ID_PATTERN.test(id)) throw invalid("verificationCommands id contains unsupported characters");
  if (!Array.isArray(argv) || argv.length === 0) throw invalid("verificationCommands argv must be a non-empty list");
  if (argv.length > VERIFICATION_MAX_ARGS) throw invalid("verificationCommands argv is too long");
  const normalized = argv.map((value) => {
    if (typeof value !== "string" || value.length === 0) {
      throw invalid("verificationCommands argv entries must be non-empty strings");
    }
    if (value.length > VERIFICATION_MAX_ARG_LENGTH) throw invalid("verificationCommands argv entry is too long");
    if (/[\u0000\n\r]/.test(value)) throw invalid("verificationCommands argv entries must be single line");
    return value;
  });
  assertAllowedExecutable(normalized[0], worktreeReal);
  return { id, argv: normalized };
}

function assertRepoRelativeFile(relativePath, worktreeReal, label) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw invalid(`${label} must be a non-empty repository-relative path`);
  }
  if (path.isAbsolute(relativePath) || relativePath.includes("\\") || relativePath.split("/").includes("..")) {
    throw invalid(`${label} must be a repository-relative path inside the worktree`);
  }
  const full = path.resolve(worktreeReal, relativePath);
  let real;
  try {
    real = fs.realpathSync(full);
  } catch {
    throw invalid(`${label} does not exist`);
  }
  if (!isInside(real, worktreeReal)) throw invalid(`${label} must stay inside the worktree`);
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) throw invalid(`${label} must not be a symlink`);
  if (!stat.isFile()) throw invalid(`${label} must be a regular file`);
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", relativePath], {
    cwd: worktreeReal,
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (tracked.status !== 0) throw invalid(`${label} must be tracked in Git`);
  return relativePath;
}

/**
 * Load the structured verification contract from the worktree `.agent-kit.yml`.
 *
 * Only `verificationCommands` is read. The free-form `commands.*` strings are
 * shell command lines and are never executed by this runner.
 * @param {string} worktreePath
 * @returns {{ id: string, argv: string[] }[]}
 */
export function loadVerificationCommands(worktreePath) {
  const worktreeReal = fs.realpathSync(worktreePath);
  const file = path.join(worktreeReal, ".agent-kit.yml");
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "ENOENT") {
      throw missing(".agent-kit.yml does not define verificationCommands");
    }
    throw error;
  }
  if (stat.isSymbolicLink()) throw invalid(".agent-kit.yml must not be a symlink");
  if (!stat.isFile()) throw invalid(".agent-kit.yml must be a regular file");

  let parsed;
  try {
    parsed = parseYaml(fs.readFileSync(file, "utf8"));
  } catch {
    throw invalid(".agent-kit.yml is not valid YAML");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw missing(".agent-kit.yml does not define verificationCommands");
  }
  const raw = /** @type {Record<string, unknown>} */ (parsed)[VERIFICATION_CONFIG_KEY];
  if (raw === undefined || raw === null) throw missing(".agent-kit.yml does not define verificationCommands");
  if (!Array.isArray(raw)) throw invalid("verificationCommands must be a list");
  if (raw.length === 0) throw missing("verificationCommands is empty");
  if (raw.length > VERIFICATION_MAX_COMMANDS) throw invalid("verificationCommands has too many entries");

  const commands = raw.map((entry) => assertCommand(entry, worktreeReal));
  const ids = new Set();
  for (const command of commands) {
    if (ids.has(command.id)) throw invalid("verificationCommands ids must be unique");
    ids.add(command.id);
  }
  return commands;
}

export function loadVerificationEnvironment(worktreePath) {
  const worktreeReal = fs.realpathSync(worktreePath);
  const file = path.join(worktreeReal, ".agent-kit.yml");
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "ENOENT") return { kind: "none" };
    throw error;
  }
  if (stat.isSymbolicLink()) throw invalid(".agent-kit.yml must not be a symlink");
  if (!stat.isFile()) throw invalid(".agent-kit.yml must be a regular file");

  let parsed;
  try {
    parsed = parseYaml(fs.readFileSync(file, "utf8"));
  } catch {
    throw invalid(".agent-kit.yml is not valid YAML");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "none" };
  const raw = /** @type {Record<string, unknown>} */ (parsed)[VERIFICATION_ENV_CONFIG_KEY];
  if (raw === undefined || raw === null) return { kind: "none" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("verificationEnvironment must be a mapping");
  const keys = Object.keys(/** @type {Record<string, unknown>} */ (raw));
  for (const key of keys) {
    if (key !== "python") throw invalid(`Unknown verificationEnvironment field: ${key}`);
  }
  const python = /** @type {{ python?: unknown }} */ (raw).python;
  if (python === undefined || python === null) return { kind: "none" };
  if (!python || typeof python !== "object" || Array.isArray(python)) {
    throw invalid("verificationEnvironment.python must be a mapping");
  }
  const record = /** @type {Record<string, unknown>} */ (python);
  for (const key of Object.keys(record)) {
    if (key !== "type" && key !== "requirements") throw invalid(`Unknown verificationEnvironment.python field: ${key}`);
  }
  if (record.type !== "venv") throw invalid("verificationEnvironment.python.type must be venv");
  const requirements = assertRepoRelativeFile(record.requirements, worktreeReal, "verificationEnvironment.python.requirements");
  return { kind: "python-venv", requirements };
}

/**
 * Build the fixed environment overlay for a verification command.
 * Nothing else is inherited: no tokens, no agent-kit configuration, no kill
 * switches, no fixture channels.
 * @param {NodeJS.ProcessEnv} env
 */
export function verificationEnv(env) {
  /** @type {NodeJS.ProcessEnv} */
  const overlay = { GIT_TERMINAL_PROMPT: "0" };
  for (const key of VERIFICATION_ENV_PASSTHROUGH) {
    const value = env[key];
    if (typeof value === "string") overlay[key] = value;
  }
  return overlay;
}

function bindPythonVenvEnvironment({ worktreePath, env }) {
  const worktreeReal = fs.realpathSync(worktreePath);
  const config = loadVerificationEnvironment(worktreeReal);
  const overlay = verificationEnv(env);
  if (!config || config.kind === "none") return overlay;
  if (config.kind !== "python-venv") throw environmentError("Unsupported verification environment");
  assertVenvRootSafe(worktreeReal);
  assertGeneratedVenvPython(worktreeReal);
  const venvRoot = path.join(worktreeReal, ".venv");
  const venvBin = path.join(venvRoot, "bin");
  overlay.VIRTUAL_ENV = venvRoot;
  overlay.PATH = overlay.PATH ? `${venvBin}${path.delimiter}${overlay.PATH}` : venvBin;
  return overlay;
}

function runSetupProcess({ spawn, command, args, cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill?.("SIGTERM");
      reject(environmentError("Verification environment setup timed out"));
    }, timeoutMs);
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    drainBounded(child.stdout, { retainedOutputBytes: 0, outputTruncated: false }, 0);
    drainBounded(child.stderr, { retainedOutputBytes: 0, outputTruncated: false }, 0);
    child.on("error", () => settle(() => reject(environmentError("Verification environment setup command failed to spawn"))));
    child.on("close", (status, signal) => {
      settle(() => {
        if (status === 0 && !signal) resolve();
        else reject(environmentError("Verification environment setup command failed"));
      });
    });
  });
}

function assertVenvRootSafe(worktreeReal) {
  const venv = path.join(worktreeReal, ".venv");
  if (!fs.existsSync(venv)) return;
  const stat = fs.lstatSync(venv);
  if (stat.isSymbolicLink()) throw environmentError("Verification environment .venv root must not be a symlink");
  if (!stat.isDirectory()) throw environmentError("Verification environment .venv must be a directory");
  const real = fs.realpathSync(venv);
  if (!isInside(real, worktreeReal)) throw environmentError("Verification environment .venv must stay inside the worktree");
}

function assertGeneratedVenvPython(worktreeReal) {
  const python = path.join(worktreeReal, ".venv", "bin", "python");
  const venvBin = path.join(worktreeReal, ".venv", "bin");
  if (!python.startsWith(`${venvBin}${path.sep}`) && python !== path.join(venvBin, "python")) {
    throw environmentError("Verification environment python path is invalid");
  }
  let stat;
  try {
    stat = fs.lstatSync(python);
  } catch {
    throw environmentError("Verification environment python executable is missing");
  }
  if (!(stat.isFile() || stat.isSymbolicLink())) {
    throw environmentError("Verification environment python executable is invalid");
  }
  if (!stat.isSymbolicLink() && (stat.mode & 0o111) === 0) {
    throw environmentError("Verification environment python executable is not executable");
  }
}

export async function prepareVerificationEnvironment(options) {
  const config = options.config ?? loadVerificationEnvironment(options.worktreePath);
  if (!config || config.kind === "none") return { prepared: false, kind: "none" };
  if (config.kind !== "python-venv") throw environmentError("Unsupported verification environment");

  const worktreeReal = fs.realpathSync(options.worktreePath);
  assertVenvRootSafe(worktreeReal);
  const env = verificationEnv(options.env ?? process.env);
  const spawn = options.spawn ?? defaultSpawn;
  const timeoutMs = options.timeoutMs ?? VERIFICATION_COMMAND_TIMEOUT_MS;

  const python = path.join(worktreeReal, ".venv", "bin", "python");
  if (!fs.existsSync(python)) {
    await runSetupProcess({ spawn, command: "python3", args: ["-m", "venv", ".venv"], cwd: worktreeReal, env, timeoutMs });
    assertVenvRootSafe(worktreeReal);
  }
  assertGeneratedVenvPython(worktreeReal);
  await runSetupProcess({
    spawn,
    command: "./.venv/bin/python",
    args: ["-m", "pip", "install", "--disable-pip-version-check", "-r", config.requirements],
    cwd: worktreeReal,
    env,
    timeoutMs,
  });
  return { prepared: true, kind: "python-venv", dependencySource: config.requirements };
}

/**
 * Run the configured verification commands in the worktree.
 *
 * Output is continuously drained so output volume cannot terminate the child.
 * Raw output is never printed, stored on the claim, persisted, or returned.
 * Only bounded output metadata leaves this function.
 * @param {{
 *   worktreePath: string,
 *   commands: { id: string, argv: string[] }[],
 *   env?: NodeJS.ProcessEnv,
 *   spawn?: typeof defaultSpawn,
 *   now?: () => number,
 *   commandTimeoutMs?: number,
 *   totalTimeoutMs?: number,
 *   retainedOutputMaxBytes?: number,
 * }} options
 */
export async function runVerificationCommands(options) {
  const env = options.env ?? process.env;
  const spawn = options.spawn ?? defaultSpawn;
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const childEnv = bindPythonVenvEnvironment({ worktreePath: options.worktreePath, env });
  /** @type {{ id: string, exitCode: number | null, passed: boolean, terminationKind: string, signal: string | null, errorCode: string | null, elapsedMs: number, timedOut: boolean, outputTruncated: boolean, retainedOutputBytes: number }[]} */
  const results = [];

  for (const command of options.commands) {
    const elapsed = now() - startedAt;
    const remaining = (options.totalTimeoutMs ?? VERIFICATION_TOTAL_TIMEOUT_MS) - elapsed;
    if (remaining <= 0) {
      results.push({
        id: command.id,
        exitCode: null,
        passed: false,
        terminationKind: "timeout",
        signal: null,
        errorCode: "ETIMEDOUT",
        elapsedMs: elapsed,
        timedOut: true,
        outputTruncated: false,
        retainedOutputBytes: 0,
      });
      throw verificationFailure(results);
    }
    const commandStartedAt = now();
    const outcome = await runVerificationProcess({
      spawn,
      command,
      cwd: options.worktreePath,
      env: childEnv,
      timeoutMs: Math.min(options.commandTimeoutMs ?? VERIFICATION_COMMAND_TIMEOUT_MS, remaining),
      retainedOutputMaxBytes: options.retainedOutputMaxBytes ?? VERIFICATION_RETAINED_OUTPUT_MAX_BYTES,
      now,
    });
    results.push({
      id: command.id,
      ...outcome,
      elapsedMs: now() - commandStartedAt,
    });
    if (!outcome.passed) throw verificationFailure(results);
  }
  return results;
}

function drainBounded(stream, state, retainedOutputMaxBytes) {
  if (!stream) return;
  stream.on("data", (chunk) => {
    const size = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk));
    const remaining = retainedOutputMaxBytes - state.retainedOutputBytes;
    if (remaining > 0) state.retainedOutputBytes += Math.min(size, remaining);
    if (size > remaining) state.outputTruncated = true;
  });
}

function exitCodeFrom(status, signal) {
  if (typeof status === "number") return status;
  if (signal) return null;
  return null;
}

function terminationKindOf({ spawnFailed, timedOut, signal, exitCode }) {
  if (spawnFailed) return "spawn-failed";
  if (timedOut) return "timeout";
  if (signal) return "signal";
  if (exitCode === 0) return "exit-zero";
  if (typeof exitCode === "number") return "exit-nonzero";
  return "spawn-failed";
}

function runVerificationProcess({ spawn, command, cwd, env, timeoutMs, retainedOutputMaxBytes }) {
  const output = { retainedOutputBytes: 0, outputTruncated: false };
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timedOut = false;
    let spawnFailed = false;
    let errorCode = null;
    try {
      child = spawn(command.argv[0], command.argv.slice(1), {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        passed: false,
        terminationKind: "spawn-failed",
        signal: null,
        errorCode: typeof error?.code === "string" ? error.code : null,
        timedOut: false,
        outputTruncated: false,
        retainedOutputBytes: 0,
      });
      return;
    }

    drainBounded(child.stdout, output, retainedOutputMaxBytes);
    drainBounded(child.stderr, output, retainedOutputMaxBytes);

    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const normalizedSignal = typeof signal === "string" ? signal : null;
      const exitCode = spawnFailed ? null : exitCodeFrom(status, normalizedSignal);
      const terminationKind = terminationKindOf({ spawnFailed, timedOut, signal: normalizedSignal, exitCode });
      resolve({
        exitCode,
        passed: terminationKind === "exit-zero",
        terminationKind,
        signal: normalizedSignal,
        errorCode,
        timedOut,
        outputTruncated: output.outputTruncated,
        retainedOutputBytes: output.retainedOutputBytes,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.once("error", (error) => {
      spawnFailed = true;
      errorCode = typeof error?.code === "string" ? error.code : null;
    });
    child.once("close", finish);
  });
}

/**
 * @param {{ status?: number | null, signal?: string | null, error?: { code?: unknown } }} outcome
 * @param {number | null} exitCode
 */
export function verificationTerminationMetadata(outcome, exitCode) {
  const signal = typeof outcome.signal === "string" ? outcome.signal : null;
  const errorCode = typeof outcome.error?.code === "string" ? outcome.error.code : null;
  const timedOut = errorCode === "ETIMEDOUT";
  let terminationKind = "exit-zero";
  if (timedOut) {
    terminationKind = "timeout";
  } else if (errorCode === "ENOBUFS") {
    terminationKind = "output-overflow";
  } else if (errorCode) {
    terminationKind = "spawn-failed";
  } else if (signal) {
    terminationKind = "signal";
  } else if (exitCode !== 0) {
    terminationKind = "exit-nonzero";
  }
  return { terminationKind, signal, errorCode, timedOut };
}

/**
 * @param {{ id: string, exitCode: number | null, passed: boolean, terminationKind?: string, signal?: string | null, errorCode?: string | null, elapsedMs?: number, timedOut?: boolean }[]} results
 */
function verificationFailure(results) {
  const error = commitRunnerError("Project verification did not pass", "verification-failed");
  error.verificationResults = results;
  return error;
}
