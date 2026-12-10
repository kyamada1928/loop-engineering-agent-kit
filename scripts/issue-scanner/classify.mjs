import { BLOCKED_REASON_CODES } from "./constants.mjs";

/**
 * Map bridge structured result into scanner terminal classification.
 * @param {{
 *   bridgeExitCode: number,
 *   bridgeResult: {
 *     result: string,
 *     runnerExitCode: number | null,
 *     cleanupResult?: string | null,
 *     worktreePreserved?: boolean,
 *     reasonCode?: string | null,
 *   },
 * }} options
 */
export function classifyBridgeOutcome(options) {
  const { bridgeExitCode, bridgeResult } = options;
  const reasonFromBridge =
    typeof bridgeResult.reasonCode === "string" && bridgeResult.reasonCode.length > 0
      ? bridgeResult.reasonCode
      : null;

  if (bridgeResult.worktreePreserved === true) {
    return {
      outcome: "blocked",
      reasonCode: reasonFromBridge ?? "cleanup-preserved-for-safety",
      result: "cleanup-preserved",
      cleanupResult: bridgeResult.cleanupResult ?? "preserved",
    };
  }

  if (
    reasonFromBridge &&
    BLOCKED_REASON_CODES.includes(reasonFromBridge)
  ) {
    return {
      outcome: "blocked",
      reasonCode: reasonFromBridge,
      result: "blocked",
      cleanupResult: bridgeResult.cleanupResult ?? undefined,
    };
  }

  if (
    bridgeExitCode === 0 &&
    bridgeResult.result === "runner-exited-zero" &&
    bridgeResult.runnerExitCode === 0
  ) {
    const cleanup = bridgeResult.cleanupResult ?? null;
    if (cleanup === null || cleanup === "removed") {
      return {
        outcome: "analyzed",
        reasonCode: "issue-analyzed",
        result: "analyzed",
        cleanupResult: cleanup ?? "removed",
      };
    }
    if (cleanup.startsWith("preserved")) {
      return {
        outcome: "blocked",
        reasonCode: "cleanup-preserved-for-safety",
        result: "cleanup-preserved",
        cleanupResult: cleanup,
      };
    }
    return {
      outcome: "failed",
      reasonCode: "unexpected-runner-exit",
      result: "failed",
      cleanupResult: cleanup,
    };
  }

  if (reasonFromBridge) {
    return {
      outcome: "failed",
      reasonCode: reasonFromBridge,
      result: "failed",
      cleanupResult: bridgeResult.cleanupResult ?? undefined,
    };
  }

  if (bridgeResult.result === "failed-before-runner") {
    return {
      outcome: "failed",
      reasonCode: "bridge-spawn-failed",
      result: "failed",
      cleanupResult: bridgeResult.cleanupResult ?? undefined,
    };
  }

  return {
    outcome: "failed",
    reasonCode: "unexpected-runner-exit",
    result: "failed",
    cleanupResult: bridgeResult.cleanupResult ?? undefined,
  };
}

/**
 * Classify pre-bridge revalidation failures into claim terminal state.
 * @param {string} reasonCode
 */
export function classifyPreBridgeFailure(reasonCode) {
  if (BLOCKED_REASON_CODES.includes(reasonCode)) {
    return { outcome: "blocked", reasonCode, result: "blocked" };
  }
  return { outcome: "failed", reasonCode, result: "failed" };
}
