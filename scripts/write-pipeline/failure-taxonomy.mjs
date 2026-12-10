export const TERMINAL_POLICY_FAILURE = "TERMINAL_POLICY_FAILURE";
export const RETRYABLE_ENVIRONMENT_FAILURE = "RETRYABLE_ENVIRONMENT_FAILURE";
export const IMPLEMENTATION_VERIFICATION_FAILURE = "IMPLEMENTATION_VERIFICATION_FAILURE";

const policy = new Set([
  "protected-path-changed",
  "diff-budget-exceeded",
  "symlink-escape-detected",
  "invalid-agent-state",
  "security-contract-violation",
  "change-digest-mismatch",
  "digest-mismatch",
  "submodule-change-detected",
]);

const environment = new Set([
  "git-identity-missing",
  "verification-baseline-failed",
  "toolchain-executable-missing",
  "toolchain-dependency-missing",
  "verification-environment-missing",
  "github-auth-failed",
  "github-availability",
  "safe-filesystem-readiness-failed",
  "state-root-unavailable",
  "worktree-setup-failed",
]);

export function classifyFailure(reasonCode, context = {}) {
  if (reasonCode === "verification-failed" && context.baselinePassed === true) return IMPLEMENTATION_VERIFICATION_FAILURE;
  if (policy.has(reasonCode)) return TERMINAL_POLICY_FAILURE;
  if (environment.has(reasonCode)) return RETRYABLE_ENVIRONMENT_FAILURE;
  return TERMINAL_POLICY_FAILURE;
}
