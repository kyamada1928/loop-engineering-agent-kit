export const QUALITY_GATE_RESULTS = Object.freeze(["PASS", "WARN", "FAIL"]);

export const QUALITY_GATE_RESULT_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "repoKey",
  "result",
  "reasonCode",
  "expectedCommitSha",
  "actualCommitSha",
  "doctorResult",
  "doctorPassCount",
  "doctorWarningCount",
  "doctorFailureCount",
  "verificationResult",
  "verificationCommandCount",
  "warningCount",
  "failureCount",
  "isolatedParityResult",
  "durationMs",
]);

export function buildQualityGateResult(partial) {
  const result = {
    schemaVersion: 1,
    timestamp: null,
    repoKey: null,
    result: "FAIL",
    reasonCode: null,
    expectedCommitSha: null,
    actualCommitSha: null,
    doctorResult: null,
    doctorPassCount: null,
    doctorWarningCount: null,
    doctorFailureCount: null,
    verificationResult: null,
    verificationCommandCount: null,
    warningCount: 0,
    failureCount: 0,
    isolatedParityResult: null,
    durationMs: 0,
    ...partial,
  };
  return assertQualityGateResult(result);
}

export function assertQualityGateResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Quality gate result must be an object");
  for (const key of Object.keys(result)) {
    if (!QUALITY_GATE_RESULT_FIELDS.includes(key)) throw new Error(`Unknown quality gate result field: ${key}`);
  }
  for (const key of QUALITY_GATE_RESULT_FIELDS) {
    if (!Object.hasOwn(result, key)) throw new Error(`Missing quality gate result field: ${key}`);
    const value = result[key];
    if (value === null || typeof value === "boolean" || typeof value === "number") continue;
    if (typeof value === "string") {
      if (value.includes("\n") || value.includes("\u0000") || value.startsWith("/")) {
        throw new Error(`Quality gate result field ${key} must be a safe single-line value`);
      }
      continue;
    }
    throw new Error(`Quality gate result field ${key} must be a primitive`);
  }
  if (!QUALITY_GATE_RESULTS.includes(String(result.result))) throw new Error("Quality gate result value is invalid");
  return result;
}

export function printQualityGateResult(result, write = (line) => process.stdout.write(`${line}\n`)) {
  write(JSON.stringify(assertQualityGateResult(result)));
}
