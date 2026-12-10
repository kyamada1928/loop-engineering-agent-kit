import { PUBLISH_RUNNER_RESULT_FIELDS, SCHEMA_VERSION } from "./constants.mjs";

export const PUBLISH_RUNNER_RESULTS = Object.freeze(["dry-run", "pr-open", "pushed", "blocked", "failed", "disabled"]);

/**
 * @param {Record<string, unknown>} partial
 */
export function buildPublishRunnerResult(partial) {
  return assertPublishRunnerResult({
    schemaVersion: SCHEMA_VERSION,
    timestamp: null,
    runId: null,
    repoKey: null,
    issueNumber: null,
    dryRun: false,
    result: "blocked",
    reasonCode: null,
    claimState: null,
    issueState: null,
    pushAttempted: false,
    pushSucceeded: false,
    draftPrCreated: false,
    pullRequestNumber: null,
    ...partial,
  });
}

/**
 * @param {Record<string, unknown>} result
 */
export function assertPublishRunnerResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Publish result must be an object");
  for (const key of Object.keys(result)) {
    if (!PUBLISH_RUNNER_RESULT_FIELDS.includes(key)) throw new Error(`Unknown publish result field: ${key}`);
  }
  for (const key of PUBLISH_RUNNER_RESULT_FIELDS) {
    if (!Object.hasOwn(result, key)) throw new Error(`Missing publish result field: ${key}`);
    const value = result[key];
    if (value === null || typeof value === "boolean" || typeof value === "number") continue;
    if (typeof value === "string" && !value.includes("\n") && !value.includes("\u0000")) continue;
    throw new Error(`Publish result field ${key} must be a primitive`);
  }
  if (!PUBLISH_RUNNER_RESULTS.includes(String(result.result))) throw new Error("Publish result value is invalid");
  return result;
}

/**
 * @param {Record<string, unknown>} result
 * @param {(line: string) => void} [write]
 */
export function printPublishRunnerResult(result, write) {
  const emit = write ?? ((line) => process.stdout.write(`${line}\n`));
  emit(JSON.stringify(assertPublishRunnerResult(result)));
}
