import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  BRIDGE_KNOWN_RESULTS,
  BRIDGE_OUTPUT_MAX_BYTES,
  BRIDGE_RESULT_FIELDS,
  BRIDGE_RESULT_SCHEMA_VERSION,
} from "./constants.mjs";
import { kitRepositoryRoot } from "./state-root.mjs";

/**
 * Resolve the dedicated bridge entrypoint inside this repository.
 * @param {string} [kitRoot]
 */
export function resolveDedicatedBridgePath(kitRoot = kitRepositoryRoot()) {
  const candidate = path.join(kitRoot, "bin", "agent-kit-openclaw-run");
  if (!fs.existsSync(candidate)) throw new Error("Dedicated bridge binary is missing");
  if (fs.lstatSync(candidate).isSymbolicLink()) throw new Error("Dedicated bridge path must not be a symlink");
  const real = fs.realpathSync(candidate);
  if (!real.startsWith(fs.realpathSync(kitRoot) + path.sep) && real !== fs.realpathSync(kitRoot)) {
    throw new Error("Dedicated bridge path escaped the kit repository");
  }
  return candidate;
}

/**
 * @param {unknown} value
 */
export function assertBridgeResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Bridge result must be an object");
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  for (const key of Object.keys(record)) {
    if (!BRIDGE_RESULT_FIELDS.includes(key)) throw new Error(`Unknown bridge result field: ${key}`);
  }
  for (const key of ["schemaVersion", "timestamp", "repoKey", "issueNumber", "dryRun", "runnerExitCode", "result"]) {
    if (!Object.hasOwn(record, key)) throw new Error(`Missing bridge result field: ${key}`);
  }
  if (record.schemaVersion !== BRIDGE_RESULT_SCHEMA_VERSION) {
    throw new Error("Bridge result schemaVersion must be 1");
  }
  if (typeof record.timestamp !== "string" || Number.isNaN(Date.parse(record.timestamp))) {
    throw new Error("Bridge result timestamp is invalid");
  }
  if (typeof record.repoKey !== "string" || record.repoKey.length === 0) {
    throw new Error("Bridge result repoKey is required");
  }
  if (typeof record.issueNumber !== "number" || !Number.isInteger(record.issueNumber) || record.issueNumber < 1) {
    throw new Error("Bridge result issueNumber must be a positive integer");
  }
  if (typeof record.dryRun !== "boolean") throw new Error("Bridge result dryRun must be boolean");
  if (record.runnerExitCode !== null) {
    if (typeof record.runnerExitCode !== "number" || !Number.isInteger(record.runnerExitCode)) {
      throw new Error("Bridge result runnerExitCode must be an integer or null");
    }
  }
  if (typeof record.result !== "string" || !BRIDGE_KNOWN_RESULTS.includes(record.result)) {
    throw new Error("Bridge result value is unknown");
  }
  if (record.cleanupResult !== undefined && record.cleanupResult !== null) {
    if (typeof record.cleanupResult !== "string" || record.cleanupResult.length === 0) {
      throw new Error("Bridge cleanupResult must be a non-empty string or null");
    }
  }
  if (record.worktreePreserved !== undefined && typeof record.worktreePreserved !== "boolean") {
    throw new Error("Bridge worktreePreserved must be boolean");
  }
  if (record.reasonCode !== undefined && record.reasonCode !== null) {
    if (typeof record.reasonCode !== "string" || record.reasonCode.length === 0) {
      throw new Error("Bridge reasonCode must be a non-empty string or null");
    }
  }
  return record;
}

/**
 * Extract the last valid bridge structured JSON record from captured output.
 * @param {string} text
 */
export function extractBridgeResult(text) {
  if (Buffer.byteLength(text, "utf8") > BRIDGE_OUTPUT_MAX_BYTES) {
    throw new Error("Bridge output exceeds safe size limit");
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  /** @type {ReturnType<typeof assertBridgeResult> | null} */
  let found = null;
  for (const line of lines) {
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    try {
      found = assertBridgeResult(parsed);
    } catch {
      // Ignore non-bridge JSON lines (runner chatter).
    }
  }
  if (!found) throw new Error("Bridge structured result was not found");
  return found;
}

/**
 * @param {{
 *   repoKey: string,
 *   issueNumber: number,
 *   expectedRepoKey: string,
 *   expectedIssueNumber: number,
 * }} options
 * @param {ReturnType<typeof assertBridgeResult>} result
 */
export function assertBridgeIdentity(result, options) {
  if (result.dryRun !== false) throw new Error("Bridge dryRun must be false for scanner runs");
  if (result.repoKey !== options.expectedRepoKey) throw new Error("Bridge repoKey mismatch");
  if (result.issueNumber !== options.expectedIssueNumber) throw new Error("Bridge issueNumber mismatch");
  return result;
}

/**
 * @param {{
 *   repoKey: string,
 *   issueNumber: number,
 *   env?: NodeJS.ProcessEnv,
 *   kitRoot?: string,
 *   spawnSyncImpl?: typeof spawnSync,
 *   maxBytes?: number,
 * }} options
 */
function isStdioMaxBufferError(error) {
  if (!error || typeof error !== "object") return false;
  const code = /** @type {{ code?: string }} */ (error).code;
  return code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}

function throwBridgeSpawnError(cause) {
  const overflow = isStdioMaxBufferError(cause);
  const error = new Error(overflow ? "Bridge output exceeds safe size limit" : "Failed to spawn dedicated bridge");
  error.reasonCode = overflow ? "bridge-output-too-large" : "bridge-spawn-failed";
  error.cause = cause;
  throw error;
}

export function invokeDedicatedBridge(options) {
  const bridgePath = resolveDedicatedBridgePath(options.kitRoot);
  const args = [bridgePath, "--repo-key", options.repoKey, "--issue", String(options.issueNumber)];
  const spawnImpl = options.spawnSyncImpl ?? spawnSync;
  const maxBuffer = options.maxBytes ?? BRIDGE_OUTPUT_MAX_BYTES;
  let result;
  try {
    result = spawnImpl(process.execPath, args, {
      cwd: options.kitRoot ?? kitRepositoryRoot(),
      encoding: "utf8",
      env: options.env ?? process.env,
      windowsHide: true,
      shell: false,
      maxBuffer,
    });
  } catch (error) {
    throwBridgeSpawnError(error);
  }
  if (result.error) {
    throwBridgeSpawnError(result.error);
  }
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (Buffer.byteLength(combined, "utf8") > (options.maxBytes ?? BRIDGE_OUTPUT_MAX_BYTES)) {
    const error = new Error("Bridge output exceeds safe size limit");
    error.reasonCode = "bridge-output-too-large";
    throw error;
  }
  let parsed;
  try {
    parsed = extractBridgeResult(combined);
  } catch (error) {
    const wrapped = new Error(error instanceof Error ? error.message : String(error));
    wrapped.reasonCode =
      error instanceof Error && error.message.includes("size")
        ? "bridge-output-too-large"
        : "bridge-output-invalid";
    throw wrapped;
  }
  try {
    assertBridgeIdentity(parsed, {
      expectedRepoKey: options.repoKey,
      expectedIssueNumber: options.issueNumber,
      repoKey: options.repoKey,
      issueNumber: options.issueNumber,
    });
  } catch (error) {
    const wrapped = new Error(error instanceof Error ? error.message : String(error));
    wrapped.reasonCode = "bridge-identity-mismatch";
    throw wrapped;
  }
  return {
    exitCode: typeof result.status === "number" ? result.status : 1,
    result: parsed,
    args,
    bridgePath,
  };
}
