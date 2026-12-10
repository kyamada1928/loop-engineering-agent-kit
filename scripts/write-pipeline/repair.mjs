import { classifyFailure } from "./failure-taxonomy.mjs";
import { createHash } from "node:crypto";

export const MAX_REPAIR_ATTEMPTS = 2;
const REPAIRABLE_TERMINATIONS = new Set(["exit-nonzero"]);

export function outputDigest(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function sanitizeFailureContext(value) {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\/Users\/[^/\s:]+/g, "<local-user>")
    .replace(/\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|OAUTH|KEY)[A-Za-z0-9_]*=[^\s]+/gi, "<redacted-secret>")
    .slice(0, 16 * 1024);
}

export function evaluateRepairEligibility(input) {
  const reasonCode = input?.reasonCode ?? "unknown";
  const failureClass = classifyFailure(reasonCode, { baselinePassed: input?.baselinePassed === true });
  if (reasonCode === "human-stop-requested") return { eligible: false, reasonCode, failureClass };
  if (failureClass !== "IMPLEMENTATION_VERIFICATION_FAILURE") return { eligible: false, reasonCode, failureClass };
  if (!REPAIRABLE_TERMINATIONS.has(input?.terminationKind ?? "exit-nonzero")) {
    return { eligible: false, reasonCode, failureClass };
  }
  return { eligible: true, reasonCode, failureClass };
}

export function nextRepairStep(claim) {
  const count = Math.min(Number(claim?.repairAttemptCount ?? 0), MAX_REPAIR_ATTEMPTS);
  if (claim?.repairState === "verification-pending") return { action: "verify", repairAttemptCount: count };
  if (count >= MAX_REPAIR_ATTEMPTS) return { action: "exhaust", repairAttemptCount: count };
  return { action: "repair", repairAttemptCount: count + 1 };
}

export async function runBoundedRepairLoop(options) {
  const maxAttempts = Math.min(options.maxAttempts ?? MAX_REPAIR_ATTEMPTS, MAX_REPAIR_ATTEMPTS);
  let attempt = Math.min(options.initialAttemptCount ?? 0, maxAttempts);
  for (;;) {
    const verification = await options.verify();
    if (verification.passed) {
      await options.updateClaim?.({
        repairEligible: attempt > 0,
        repairAttemptCount: attempt,
        repairAttemptLimit: maxAttempts,
        repairState: attempt > 0 ? "succeeded" : "not-needed",
        lastFailedCommandId: verification.commandId,
        lastRepairResult: "verification-passed",
        lastRepairCompletedAt: options.now?.().toISOString?.() ?? new Date().toISOString(),
        verificationCheckpoint: "passed",
      });
      return { result: "verified", repairAttempts: attempt, verificationCommandId: verification.commandId, exitCode: verification.exitCode };
    }
    const eligibility = evaluateRepairEligibility({
      reasonCode: verification.reasonCode ?? "verification-failed",
      baselinePassed: options.baselinePassed !== false,
      terminationKind: verification.terminationKind,
    });
    if (!eligibility.eligible) {
      return { result: "blocked", reasonCode: eligibility.reasonCode, failureClass: eligibility.failureClass, repairAttempts: attempt, verificationCommandId: verification.commandId, exitCode: verification.exitCode };
    }
    if (attempt > 0 && options.stopAfterRepairVerificationFailure === true) {
      await options.updateClaim?.({
        repairEligible: true,
        repairAttemptCount: attempt,
        repairAttemptLimit: maxAttempts,
        repairState: "exhausted",
        lastFailedCommandId: verification.commandId,
        lastFailureClassification: eligibility.failureClass,
        lastFailureOutputDigest: outputDigest(`${verification.stdout ?? ""}\n${verification.stderr ?? ""}`),
        lastRepairResult: "verification-failed",
        verificationCheckpoint: "failed",
      });
      return { result: "blocked", reasonCode: eligibility.reasonCode, failureClass: eligibility.failureClass, repairAttempts: attempt, verificationCommandId: verification.commandId, exitCode: verification.exitCode };
    }
    if (attempt === maxAttempts) {
      await options.updateClaim?.({
        repairEligible: true,
        repairAttemptCount: maxAttempts,
        repairAttemptLimit: maxAttempts,
        repairState: "exhausted",
        lastFailedCommandId: verification.commandId,
        lastFailureClassification: eligibility.failureClass,
        lastFailureOutputDigest: outputDigest(`${verification.stdout ?? ""}\n${verification.stderr ?? ""}`),
        lastRepairResult: "verification-failed",
        verificationCheckpoint: "failed",
      });
      return { result: "blocked", reasonCode: "repair-attempts-exhausted", repairAttempts: maxAttempts, verificationCommandId: verification.commandId, exitCode: verification.exitCode };
    }
    attempt += 1;
    const combinedOutput = `${verification.stdout ?? ""}\n${verification.stderr ?? ""}`;
    await options.updateClaim?.({
      repairEligible: true,
      repairAttemptCount: attempt,
      repairAttemptLimit: maxAttempts,
      repairState: "repairing",
      lastFailedCommandId: verification.commandId,
      lastFailureClassification: eligibility.failureClass,
      lastFailureOutputDigest: outputDigest(combinedOutput),
      lastRepairStartedAt: options.now?.().toISOString?.() ?? new Date().toISOString(),
      preRepairDiffDigest: options.currentDiffDigest,
      verificationCheckpoint: "failed",
    });
    try {
      await options.repair({
        originalIssueTask: options.originalIssueTask ?? "",
        approvedScope: options.approvedScope ?? "",
        currentDiffSummary: options.currentDiffSummary ?? "",
        verificationCommandId: verification.commandId,
        failureClassification: eligibility.failureClass,
        failingCommandExitCode: verification.exitCode,
        failureContext: sanitizeFailureContext(combinedOutput),
        repairAttemptNumber: attempt,
        attemptsLeft: maxAttempts - attempt,
        destructiveOperations: "forbidden",
      });
    } catch (error) {
      const reasonCode = error && typeof error === "object" && typeof error.reasonCode === "string" ? error.reasonCode : "codex-repair-failed";
      await options.updateClaim?.({
        repairAttemptCount: attempt,
        repairAttemptLimit: maxAttempts,
        repairState: reasonCode === "human-stop-requested" ? "blocked" : "exhausted",
        lastRepairCompletedAt: options.now?.().toISOString?.() ?? new Date().toISOString(),
        lastRepairResult: reasonCode,
      });
      return { result: "blocked", reasonCode, repairAttempts: attempt, verificationCommandId: verification.commandId, exitCode: verification.exitCode };
    }
    const safety = await options.inspectSafety();
    if (!safety.ok) {
      const failureClass = classifyFailure(safety.reasonCode);
      await options.updateClaim?.({
        repairAttemptCount: attempt,
        repairAttemptLimit: maxAttempts,
        repairState: "blocked",
        lastRepairCompletedAt: options.now?.().toISOString?.() ?? new Date().toISOString(),
        lastRepairResult: safety.reasonCode,
      });
      return { result: "blocked", reasonCode: safety.reasonCode, failureClass, repairAttempts: attempt };
    }
    await options.updateClaim?.({
      repairAttemptCount: attempt,
      repairAttemptLimit: maxAttempts,
      repairState: "verification-pending",
      lastRepairCompletedAt: options.now?.().toISOString?.() ?? new Date().toISOString(),
      lastRepairResult: "codex-exit-zero",
      postRepairDiffDigest: safety.changeSetDigest,
      changedFileCount: safety.changedFileCount,
      addedLines: safety.addedLines,
      deletedLines: safety.deletedLines,
      verificationCheckpoint: "targeted-retry-pending",
    });
  }
}
