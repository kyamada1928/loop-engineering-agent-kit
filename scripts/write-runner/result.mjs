import { SCHEMA_VERSION, WRITE_RUNNER_RESULT_FIELDS } from "./constants.mjs";

/** @type {readonly string[]} */
export const WRITE_RUNNER_RESULTS = Object.freeze([
  "dry-run",
  "implemented",
  "blocked",
  "failed",
  "not-eligible",
  "disabled",
]);

/**
 * Build the single result object. Field names are restricted to the allowlist and
 * values are restricted to primitives, so absolute paths, Issue text, changed path
 * lists, prompts, Codex output, and env values cannot reach stdout by accident.
 * @param {Record<string, unknown>} partial
 */
export function buildWriteRunnerResult(partial) {
  const result = {
    schemaVersion: SCHEMA_VERSION,
    timestamp: null,
    repoKey: null,
    issueNumber: null,
    dryRun: false,
    eligible: false,
    result: "blocked",
    reasonCode: null,
    lockAcquired: false,
    writeClaimCreated: false,
    writeClaimState: null,
    issueStateTransition: "none",
    codexExitCode: null,
    codexTerminationKind: null,
    codexElapsedMs: null,
    codexOutputTruncated: false,
    codexRetainedOutputBytes: null,
    changedFileCount: null,
    addedLines: null,
    deletedLines: null,
    changeSetDigest: null,
    worktreePreserved: false,
    staleLockRecovered: false,
    ...partial,
  };
  return assertWriteRunnerResult(result);
}

/**
 * @param {Record<string, unknown>} result
 */
export function assertWriteRunnerResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("Write runner result must be an object");
  }
  for (const key of Object.keys(result)) {
    if (!WRITE_RUNNER_RESULT_FIELDS.includes(key)) throw new Error(`Unknown write runner result field: ${key}`);
  }
  for (const key of WRITE_RUNNER_RESULT_FIELDS) {
    if (!Object.hasOwn(result, key)) throw new Error(`Missing write runner result field: ${key}`);
    const value = result[key];
    if (value === null || typeof value === "boolean" || typeof value === "number") continue;
    if (typeof value === "string") {
      if (value.includes("\n") || value.includes("\u0000")) {
        throw new Error(`Write runner result field ${key} must be single line`);
      }
      continue;
    }
    throw new Error(`Write runner result field ${key} must be a primitive`);
  }
  if (typeof result.result !== "string" || !WRITE_RUNNER_RESULTS.includes(result.result)) {
    throw new Error("Write runner result value is invalid");
  }
  return result;
}

/**
 * Print exactly one JSON line on stdout.
 * @param {Record<string, unknown>} result
 * @param {(line: string) => void} [write]
 */
export function printWriteRunnerResult(result, write) {
  const emit = write ?? ((line) => process.stdout.write(`${line}\n`));
  emit(JSON.stringify(assertWriteRunnerResult(result)));
}
