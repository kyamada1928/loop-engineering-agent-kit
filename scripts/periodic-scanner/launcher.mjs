import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInside } from "../codex-runner/worktree.mjs";
import {
  EX_CONFIG,
  EX_INTERNAL,
  EX_OK,
  EX_OUTPUT,
  EX_PREFLIGHT,
  EX_USAGE,
  FIXED_REPO_KEY,
  SCANNER_OUTPUT_MAX_BYTES,
  SCANNER_RESULT_FIELDS,
  SCANNER_TIMEOUT_MS,
  SCHEMA_VERSION,
} from "./constants.mjs";
import { assertAbsolutePath, loadAndValidateConfig } from "./config.mjs";
import { assertAgentKitRuntimeReady, KitPreflightError } from "./kit-preflight.mjs";
import { appendSafeLogRecord } from "./log.mjs";
import { buildFixedSafePath, requireCommands } from "./path-env.mjs";

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

/**
 * @param {string[]} argv
 */
export function parseLauncherArgs(argv) {
  /** @type {{ configPath?: string }} */
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    if (token !== "--config") {
      throw new Error(`Unsupported option: ${token}`);
    }
    if (Object.hasOwn(options, "configPath")) {
      throw new Error("Duplicate option: --config");
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error("Missing value for --config");
    }
    assertAbsolutePath(value, "Config path");
    options.configPath = value;
    index += 1;
  }
  if (!options.configPath) {
    throw new Error("Missing required option: --config");
  }
  return { configPath: options.configPath };
}

/**
 * @param {unknown} value
 */
function assertScannerResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Scanner output must be a JSON object");
  }
  for (const key of Object.keys(value)) {
    if (!SCANNER_RESULT_FIELDS.includes(key)) {
      throw new Error(`Unknown scanner result field: ${key}`);
    }
  }
  for (const field of SCANNER_RESULT_FIELDS) {
    if (!Object.hasOwn(value, field)) {
      throw new Error(`Missing scanner result field: ${field}`);
    }
  }
  if (/** @type {{ schemaVersion: unknown }} */ (value).schemaVersion !== SCHEMA_VERSION) {
    throw new Error("Scanner schemaVersion must be 1");
  }
  return /** @type {Record<(typeof SCANNER_RESULT_FIELDS)[number], unknown>} */ (value);
}

/**
 * @param {string} stdout
 */
export function parseScannerStdout(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new Error("Scanner output is empty");
  }
  let lastValid = null;
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error("Scanner output is not valid JSON");
    }
    lastValid = assertScannerResult(parsed);
  }
  return lastValid;
}

/**
 * @param {Record<string, unknown>} scannerResult
 */
export function deriveLogResult(scannerResult) {
  if (scannerResult.claimState === "analyzed" || scannerResult.reasonCode === "issue-analyzed") {
    return "analyzed";
  }
  if (scannerResult.claimState === "blocked") return "blocked";
  if (scannerResult.claimState === "failed") return "failed";
  if (scannerResult.reasonCode === "no-eligible-issue") return "no-candidate";
  return typeof scannerResult.reasonCode === "string" ? scannerResult.reasonCode : "unknown";
}

/**
 * @param {Record<string, unknown>} scannerResult
 */
function buildLogRecordFromScanner(scannerResult, scannerExitCode, stderrPresent, timestamp) {
  return {
    schemaVersion: SCHEMA_VERSION,
    timestamp,
    repoKey: FIXED_REPO_KEY,
    launcherExitCode: scannerExitCode,
    scannerExitCode,
    candidateFound: Boolean(scannerResult.candidateFound),
    candidateIssueNumber:
      typeof scannerResult.candidateIssueNumber === "number" ? scannerResult.candidateIssueNumber : null,
    reasonCode: typeof scannerResult.reasonCode === "string" ? scannerResult.reasonCode : null,
    issueStateTransition:
      typeof scannerResult.issueStateTransition === "string" ? scannerResult.issueStateTransition : "none",
    bridgeInvoked: Boolean(scannerResult.bridgeInvoked),
    bridgeExitCode: typeof scannerResult.bridgeExitCode === "number" ? scannerResult.bridgeExitCode : null,
    claimState: typeof scannerResult.claimState === "string" ? scannerResult.claimState : null,
    result: deriveLogResult(scannerResult),
    stderrPresent,
  };
}

/**
 * @param {Record<string, unknown>} partial
 * @param {number} launcherExitCode
 * @param {number|null} scannerExitCode
 * @param {boolean} stderrPresent
 * @param {string} timestamp
 */
function buildFailureLogRecord(partial, launcherExitCode, scannerExitCode, stderrPresent, timestamp) {
  return {
    schemaVersion: SCHEMA_VERSION,
    timestamp,
    repoKey: FIXED_REPO_KEY,
    launcherExitCode,
    scannerExitCode,
    candidateFound: false,
    candidateIssueNumber: null,
    reasonCode: typeof partial.reasonCode === "string" ? partial.reasonCode : "launcher-error",
    issueStateTransition: "none",
    bridgeInvoked: false,
    bridgeExitCode: null,
    claimState: null,
    result: typeof partial.result === "string" ? partial.result : "error",
    stderrPresent,
  };
}

/**
 * @param {string} kitRoot
 */
function resolveScannerScript(kitRoot) {
  const scannerPath = path.join(kitRoot, "scripts", "issue-scanner.mjs");
  if (!fs.existsSync(scannerPath)) {
    throw new Error("Scanner script does not exist");
  }
  const stat = fs.lstatSync(scannerPath);
  if (stat.isSymbolicLink()) {
    throw new Error("Scanner script must not be a symlink");
  }
  if (!stat.isFile()) {
    throw new Error("Scanner path must be a regular file");
  }
  const kitReal = realpath(kitRoot);
  const scannerReal = realpath(scannerPath);
  if (!isInside(scannerReal, kitReal)) {
    throw new Error("Scanner script must remain inside kit root");
  }
  return scannerPath;
}

export function kitRepositoryRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

/**
 * @param {{
 *   configPath: string,
 *   env?: NodeJS.ProcessEnv,
 *   spawnSyncImpl?: typeof spawnSync,
 *   now?: () => Date,
 *   kitRoot?: string,
 *   execText?: (command: string, args: string[], options?: { cwd?: string }) => string,
 *   skipKitPreflight?: boolean,
 * }} options
 */
export function runPeriodicScan(options) {
  const env = options.env ?? process.env;
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  const now = options.now ?? (() => new Date());
  const kitRoot = options.kitRoot ?? kitRepositoryRoot();
  const timestamp = now().toISOString();

  let config;
  try {
    config = loadAndValidateConfig(options.configPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: EX_CONFIG,
      logRecord: null,
      scannerResult: null,
      error: message,
    };
  }

  if (!options.skipKitPreflight) {
    try {
      assertAgentKitRuntimeReady(kitRoot, { execText: options.execText });
    } catch (error) {
      const reasonCode =
        error instanceof KitPreflightError ? error.reasonCode : "agent-kit-runtime-preflight-failed";
      const message = error instanceof Error ? error.message : String(error);
      const logRecord = buildFailureLogRecord(
        { reasonCode, result: "preflight-error" },
        EX_PREFLIGHT,
        null,
        false,
        timestamp,
      );
      try {
        appendSafeLogRecord({ stateRoot: config.stateRoot, record: logRecord });
      } catch {
        // Best effort.
      }
      return { exitCode: EX_PREFLIGHT, logRecord, scannerResult: null, error: message };
    }
  }

  let fixedPath = env.PATH ?? "";
  if (!fixedPath) {
    const commands = requireCommands(env);
    fixedPath = buildFixedSafePath({ home: env.HOME ?? "", commandPaths: commands });
  }
  const childEnv = {
    ...env,
    PATH: fixedPath,
    AGENT_KIT_OPENCLAW_REPO_MAP_FILE: config.repoMapFile,
    AGENT_KIT_ALLOWED_REPOS: config.allowedRepos.join(path.delimiter),
    AGENT_KIT_WORKTREE_ROOT: config.worktreeRoot,
    AGENT_KIT_STATE_ROOT: config.stateRoot,
  };

  let scannerPath;
  try {
    scannerPath = resolveScannerScript(kitRoot);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const logRecord = buildFailureLogRecord(
      { reasonCode: "scanner-path-invalid", result: "config-error" },
      EX_CONFIG,
      null,
      false,
      timestamp,
    );
    try {
      appendSafeLogRecord({ stateRoot: config.stateRoot, record: logRecord });
    } catch {
      // Best effort.
    }
    return { exitCode: EX_CONFIG, logRecord, scannerResult: null, error: message };
  }

  let spawnResult;
  try {
    spawnResult = spawnSyncImpl(process.execPath, [scannerPath, "--repo-key", FIXED_REPO_KEY], {
      cwd: kitRoot,
      encoding: "utf8",
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
      maxBuffer: SCANNER_OUTPUT_MAX_BYTES,
      timeout: SCANNER_TIMEOUT_MS,
      killSignal: "SIGTERM",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isOutputError = /** @type {{ code?: string }} */ (error).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    const exitCode = isOutputError ? EX_OUTPUT : EX_INTERNAL;
    const logRecord = buildFailureLogRecord(
      {
        reasonCode: isOutputError ? "scanner-output-too-large" : "scanner-spawn-failed",
        result: isOutputError ? "output-error" : "internal-error",
      },
      exitCode,
      null,
      false,
      timestamp,
    );
    try {
      appendSafeLogRecord({ stateRoot: config.stateRoot, record: logRecord });
    } catch {
      // Best effort.
    }
    return { exitCode, logRecord, scannerResult: null, error: message };
  }

  const stderrPresent = Boolean(spawnResult.stderr && spawnResult.stderr.length > 0);
  const scannerExitCode =
    typeof spawnResult.status === "number" ? spawnResult.status : spawnResult.error ? EX_INTERNAL : EX_INTERNAL;

  if (spawnResult.error) {
    const isOutputError = spawnResult.error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    const isTimeout = spawnResult.signal === "SIGTERM" || /TIMEOUT/i.test(spawnResult.error.message);
    const exitCode = isOutputError ? EX_OUTPUT : EX_INTERNAL;
    const logRecord = buildFailureLogRecord(
      {
        reasonCode: isOutputError
          ? "scanner-output-too-large"
          : isTimeout
            ? "scanner-timeout"
            : "scanner-spawn-failed",
        result: isOutputError ? "output-error" : isTimeout ? "timeout" : "internal-error",
      },
      exitCode,
      scannerExitCode,
      stderrPresent,
      timestamp,
    );
    try {
      appendSafeLogRecord({ stateRoot: config.stateRoot, record: logRecord });
    } catch {
      // Best effort.
    }
    return {
      exitCode,
      logRecord,
      scannerResult: null,
      error: spawnResult.error.message,
    };
  }

  let scannerResult;
  try {
    scannerResult = parseScannerStdout(spawnResult.stdout ?? "");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const logRecord = buildFailureLogRecord(
      { reasonCode: "scanner-output-invalid", result: "output-error" },
      EX_OUTPUT,
      scannerExitCode,
      stderrPresent,
      timestamp,
    );
    try {
      appendSafeLogRecord({ stateRoot: config.stateRoot, record: logRecord });
    } catch {
      // Best effort.
    }
    return { exitCode: EX_OUTPUT, logRecord, scannerResult: null, error: message };
  }

  const logRecord = buildLogRecordFromScanner(scannerResult, scannerExitCode, stderrPresent, timestamp);
  appendSafeLogRecord({ stateRoot: config.stateRoot, record: logRecord });

  return {
    exitCode: scannerExitCode,
    logRecord,
    scannerResult,
  };
}

/**
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   spawnSyncImpl?: typeof spawnSync,
 *   now?: () => Date,
 *   kitRoot?: string,
 *   execText?: (command: string, args: string[], options?: { cwd?: string }) => string,
 *   skipKitPreflight?: boolean,
 *   stdout?: (payload: Record<string, unknown>) => void,
 *   stderr?: (line: string) => void,
 * }} [deps]
 */
export function main(argv, deps = {}) {
  const writeErr = deps.stderr ?? ((line) => console.error(line));
  const writeOut =
    deps.stdout ??
    ((payload) => {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    });

  let parsed;
  try {
    parsed = parseLauncherArgs(argv);
  } catch (error) {
    writeErr(error instanceof Error ? error.message : String(error));
    return EX_USAGE;
  }

  const outcome = runPeriodicScan({
    configPath: parsed.configPath,
    env: deps.env ?? process.env,
    spawnSyncImpl: deps.spawnSyncImpl,
    now: deps.now,
    kitRoot: deps.kitRoot,
    execText: deps.execText,
    skipKitPreflight: deps.skipKitPreflight,
  });

  if (outcome.error && outcome.exitCode !== EX_OK) {
    writeErr(outcome.error);
  }

  writeOut({
    schemaVersion: SCHEMA_VERSION,
    repoKey: FIXED_REPO_KEY,
    exitCode: outcome.exitCode,
    result: outcome.logRecord?.result ?? "error",
    candidateFound: outcome.logRecord?.candidateFound ?? false,
    stderrPresent: outcome.logRecord?.stderrPresent ?? false,
  });

  return outcome.exitCode;
}
