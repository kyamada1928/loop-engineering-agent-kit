import { COMMIT_RUNNER_RESULT_FIELDS, SCHEMA_VERSION } from "./constants.mjs";

/** @type {readonly string[]} */
export const COMMIT_RUNNER_RESULTS = Object.freeze(["dry-run", "committed", "blocked", "failed", "disabled"]);

/**
 * Build the single result object. Field names are restricted to the allowlist
 * and values are restricted to primitives, so absolute paths, Issue text,
 * changed path lists, verification output, and env values cannot reach stdout
 * by accident. `branchName` is the fixed derived branch, never a path.
 * @param {Record<string, unknown>} partial
 */
export function buildCommitRunnerResult(partial) {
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
    writeClaimState: null,
    issueStateTransition: "none",
    branchCreated: false,
    branchName: null,
    commitCreated: false,
    commitSha: null,
    verificationCommandCount: null,
    verificationPassed: null,
    changedFileCount: null,
    addedLines: null,
    deletedLines: null,
    changeSetDigest: null,
    worktreePreserved: true,
    pushed: false,
    ...partial,
  };
  return assertCommitRunnerResult(result);
}

/**
 * @param {Record<string, unknown>} result
 */
export function assertCommitRunnerResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("Commit runner result must be an object");
  }
  for (const key of Object.keys(result)) {
    if (!COMMIT_RUNNER_RESULT_FIELDS.includes(key)) throw new Error(`Unknown commit runner result field: ${key}`);
  }
  for (const key of COMMIT_RUNNER_RESULT_FIELDS) {
    if (!Object.hasOwn(result, key)) throw new Error(`Missing commit runner result field: ${key}`);
    const value = result[key];
    if (value === null || typeof value === "boolean" || typeof value === "number") continue;
    if (typeof value === "string") {
      if (value.includes("\n") || value.includes("\u0000")) {
        throw new Error(`Commit runner result field ${key} must be single line`);
      }
      continue;
    }
    throw new Error(`Commit runner result field ${key} must be a primitive`);
  }
  if (typeof result.result !== "string" || !COMMIT_RUNNER_RESULTS.includes(result.result)) {
    throw new Error("Commit runner result value is invalid");
  }
  if (result.pushed !== false) throw new Error("Commit runner must never report a push");
  return result;
}

/**
 * Print exactly one JSON line on stdout.
 * @param {Record<string, unknown>} result
 * @param {(line: string) => void} [write]
 */
export function printCommitRunnerResult(result, write) {
  const emit = write ?? ((line) => process.stdout.write(`${line}\n`));
  emit(JSON.stringify(assertCommitRunnerResult(result)));
}
