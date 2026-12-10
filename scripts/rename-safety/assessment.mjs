const SAFE = "NON_BLOCKING_LEGACY_STATE";

function pendingArtifact(artifacts = []) {
  return artifacts.some((artifact) => artifact?.state === "pending");
}

function terminalPullRequest(pullRequest) {
  return pullRequest?.state === "MERGED";
}

function blocked(status, reasonCodes, input) {
  return {
    workflow: input.workflow ?? { state: null },
    runtimeOwnership: input.ownership ?? { status: "OWNERSHIP_UNKNOWN" },
    claimConsistency: input.claimConsistency ?? { status: "INSUFFICIENT_EVIDENCE" },
    githubLifecycle: {
      status: terminalPullRequest(input.pullRequest) ? "TERMINAL" : "NON_TERMINAL",
      pullRequest: input.pullRequest?.number ?? null,
    },
    replay: input.replay ?? { status: "REPLAY_UNKNOWN" },
    legacyLookup: input.legacyLookup ?? { supported: false },
    renameSafety: { status, reasonCodes },
  };
}

/**
 * Pure, read-only repository rename-safety assessment.
 * Workflow state and claim consistency never imply runtime ownership.
 */
export function assessRepositoryRenameSafety(input = {}) {
  const ownershipStatus = input.ownership?.status;
  if (ownershipStatus === "ACTIVE_OWNERSHIP") return blocked("ACTIVE_BLOCKER", ["ACTIVE_OWNERSHIP"], input);
  if (ownershipStatus !== "NO_ACTIVE_OWNERSHIP") return blocked("UNKNOWN_BLOCKER", ["OWNERSHIP_UNKNOWN"], input);
  if (!terminalPullRequest(input.pullRequest)) return blocked("REMEDIATION_REQUIRED", ["GITHUB_LIFECYCLE_NOT_TERMINAL"], input);
  if (pendingArtifact(input.artifacts)) return blocked("ACTIVE_BLOCKER", ["PENDING_ARTIFACT"], input);
  if (input.activeRecovery === true) return blocked("ACTIVE_BLOCKER", ["ACTIVE_RECOVERY"], input);
  if (input.replay?.status === "REPLAY_CAPABLE") return blocked("ACTIVE_BLOCKER", ["REPLAY_CAPABLE"], input);
  if (input.replay?.status !== "NO_REPLAY_PATH") return blocked("UNKNOWN_BLOCKER", ["REPLAY_UNKNOWN"], input);
  if (input.legacyLookup?.supported !== true) return blocked("REMEDIATION_REQUIRED", ["LEGACY_LOOKUP_UNAVAILABLE"], input);
  return {
    workflow: input.workflow ?? { state: null },
    runtimeOwnership: input.ownership,
    claimConsistency: input.claimConsistency ?? { status: "INSUFFICIENT_EVIDENCE" },
    githubLifecycle: { status: "TERMINAL", pullRequest: input.pullRequest.number },
    replay: input.replay,
    legacyLookup: input.legacyLookup,
    renameSafety: { status: SAFE, reasonCodes: ["TERMINAL_LIFECYCLE", "NO_ACTIVE_OWNERSHIP", "NO_PENDING_ARTIFACT", "NO_REPLAY_PATH", "LEGACY_LOOKUP_SUPPORTED"] },
  };
}
