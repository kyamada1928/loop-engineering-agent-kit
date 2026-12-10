/**
 * M-11b isolated workspace-write runner constants. The write-claim schema, the
 * reason codes, and the branch name are shared with the M-11c commit runner.
 * Contract source: docs/adr/ADR-0003-workspace-write-branch-pr-lifecycle.md
 */

import {
  AGENT_STATE_LABELS,
  BLOCKED_LABEL,
  FAILED_LABEL,
  DONE_LABEL,
  IMPLEMENTING_LABEL,
  M11_WRITE_REQUIRED_REPO_LABELS,
  PR_OPEN_LABEL,
  WRITE_APPROVED_LABEL,
} from "../agent-state-validator.mjs";

export {
  AGENT_STATE_LABELS,
  BLOCKED_LABEL,
  FAILED_LABEL,
  DONE_LABEL,
  IMPLEMENTING_LABEL,
  M11_WRITE_REQUIRED_REPO_LABELS,
  PR_OPEN_LABEL,
  WRITE_APPROVED_LABEL,
};

export const SCHEMA_VERSION = 1;
export const WRITE_CLAIM_SCHEMA_VERSION = 1;

/** Fixed argv for `codex exec` in workspace-write mode. Prompt arrives on stdin. */
/** @type {readonly string[]} */
export const CODEX_ARGS = Object.freeze(["exec", "-c", 'approval_policy="never"', "--sandbox", "workspace-write", "-"]);

export const CODEX_TIMEOUT_MS = 30 * 60 * 1000;
export const CODEX_RETAINED_OUTPUT_MAX_BYTES = 64 * 1024;
export const ISSUE_BODY_LIMIT = 64_000;

/** Initial PoC hard diff limits (ADR-0003). */
export const DIFF_BUDGET = Object.freeze({
  maxChangedFiles: 20,
  maxAddedLines: 1000,
  maxDeletedLines: 1000,
  maxFileBytes: 1_048_576,
});

/**
 * Hard-coded protected paths. Project `.agent-kit.yml` may add to this list but
 * must never disable an entry.
 * @type {readonly string[]}
 */
export const HARD_CODED_PROTECTED_PATHS = Object.freeze([
  ".git/**",
  ".github/workflows/**",
  ".env",
  ".env.*",
  "**/*.pem",
  "**/*.key",
  "**/*token*",
  "**/*secret*",
  "**/auth.json",
  "AGENTS.md",
  ".agent-kit.yml",
]);

/** Subset of HARD_CODED_PROTECTED_PATHS matched case-insensitively. */
/** @type {readonly string[]} */
export const CASE_INSENSITIVE_PROTECTED_PATHS = Object.freeze(["**/*token*", "**/*secret*"]);

/** Additional filename patterns rejected when a run *adds* the file. */
/** @type {readonly string[]} */
export const SECRET_LIKE_FILE_PATTERNS = Object.freeze([
  "**/id_rsa",
  "**/id_dsa",
  "**/id_ecdsa",
  "**/id_ed25519",
  "**/*.p12",
  "**/*.pfx",
  "**/*.jks",
  "**/*.keystore",
  "**/*.mobileprovision",
  "**/*.p8",
  "**/*.ppk",
  "**/credentials.json",
  "**/.netrc",
  "**/.npmrc",
  "**/.pypirc",
]);

/** M-11b/M-11c/M-11d write-claim states. */
/** @type {readonly string[]} */
export const WRITE_CLAIM_STATES = Object.freeze([
  "approved",
  "implementing",
  "implemented",
  "committed",
  "pushed",
  "pr-open",
  "merged",
  "superseded",
  "blocked",
  "failed",
]);

/**
 * `implemented` is the M-11b terminal success and the M-11c entry point, so it
 * is the only non-initial state with outgoing transitions.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const WRITE_CLAIM_TRANSITIONS = Object.freeze({
  approved: Object.freeze(["implementing", "blocked", "failed"]),
  implementing: Object.freeze(["implementing", "implemented", "blocked", "failed"]),
  implemented: Object.freeze(["implemented", "committed", "blocked", "failed"]),
  committed: Object.freeze(["pushed", "failed"]),
  pushed: Object.freeze(["pr-open", "failed"]),
  "pr-open": Object.freeze(["merged"]),
  merged: Object.freeze([]),
  superseded: Object.freeze([]),
  blocked: Object.freeze([]),
  failed: Object.freeze([]),
});

/** @type {readonly string[]} */
export const WRITE_CLAIM_REQUIRED_FIELDS = Object.freeze([
  "schemaVersion",
  "runId",
  "pid",
  "createdAt",
  "repositoryOwner",
  "repositoryName",
  "issueNumber",
  "state",
]);

/**
 * `pullRequestNumber` is written by M-11d only after a draft PR is verified.
 * `branchName` and `commitSha` are written by M-11c and carried forward.
 * @type {readonly string[]}
 */
export const WRITE_CLAIM_OPTIONAL_FIELDS = Object.freeze([
  "updatedAt",
  "reasonCode",
  "baseCommitSha",
  "codexExitCode",
  "changeSetDigest",
  "changedFileCount",
  "addedLines",
  "deletedLines",
  "branchName",
  "commitSha",
  "pullRequestNumber",
  "mergedCommitSha",
  "mergedAt",
  "expectedReviewedHeadSha",
  "mergeMethod",
  "cleanupStatus",
  "attemptId",
  "supersededAt",
  "supersededByAttemptId",
  "supersededReasonCode",
  "oldWorktreePreservation",
  "codexTerminationKind",
  "codexElapsedMs",
  "codexOutputTruncated",
  "codexRetainedOutputBytes",
  "approvalContextDigest",
  "repairEligible",
  "repairAttemptCount",
  "repairAttemptLimit",
  "repairState",
  "lastFailedCommandId",
  "lastFailureClassification",
  "lastFailureOutputDigest",
  "lastRepairStartedAt",
  "lastRepairCompletedAt",
  "lastRepairResult",
  "preRepairDiffDigest",
  "postRepairDiffDigest",
  "verificationCheckpoint",
  "executionStage",
]);

/** @type {readonly string[]} */
export const WRITE_CLAIM_METADATA_FIELDS = Object.freeze([
  ...WRITE_CLAIM_REQUIRED_FIELDS,
  ...WRITE_CLAIM_OPTIONAL_FIELDS,
]);

export const EX_OK = 0;
export const EX_INTERNAL = 1;
export const EX_USAGE = 2;
export const EX_CONFIG = 3;
export const EX_PREFLIGHT = 4;
export const EX_GITHUB = 5;
export const EX_LOCK_CONFLICT = 6;
export const EX_CLAIM_CONFLICT = 7;
export const EX_LABEL_LIFECYCLE = 8;
export const EX_FAILED = 9;
export const EX_CLAIM_TERMINAL = 10;
export const EX_BLOCKED = 11;

/** Workspace-write stays inert unless this environment variable is exactly "1". */
export const KILL_SWITCH_ENV = "AGENT_KIT_ENABLE_WORKSPACE_WRITE";
export const KILL_SWITCH_ENABLED_VALUE = "1";

export const LOCK_ACTION = "issue-workspace-write";

export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const OWNER_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Fixed implementation branch name. M-11b only checks for its absence;
 * M-11c creates it from the preserved worktree.
 * @param {number} issueNumber
 */
export function implementationBranchName(issueNumber) {
  if (typeof issueNumber !== "number" || !Number.isInteger(issueNumber) || issueNumber < 1) {
    throw new Error("Issue number must be a positive integer");
  }
  return `agent/issue-${issueNumber}-implementation`;
}

/**
 * Allowlist for the single JSON line printed on stdout. Anything outside this
 * list (absolute paths, Issue body, env values, changed path lists) is never printed.
 * @type {readonly string[]}
 */
export const WRITE_RUNNER_RESULT_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "repoKey",
  "issueNumber",
  "dryRun",
  "eligible",
  "result",
  "reasonCode",
  "lockAcquired",
  "writeClaimCreated",
  "writeClaimState",
  "issueStateTransition",
  "codexExitCode",
  "codexTerminationKind",
  "codexElapsedMs",
  "codexOutputTruncated",
  "codexRetainedOutputBytes",
  "changedFileCount",
  "addedLines",
  "deletedLines",
  "changeSetDigest",
  "worktreePreserved",
  "staleLockRecovered",
]);

/** @type {readonly string[]} */
export const BLOCKED_REASON_CODES = Object.freeze([
  "workspace-write-disabled",
  "local-commit-disabled",
  "global-execution-lock-conflict",
  "issue-not-found-before-run",
  "write-approval-missing",
  "invalid-agent-label-state",
  "read-only-analysis-missing",
  "write-claim-conflict",
  "branch-already-exists",
  "open-pr-already-exists",
  "repository-dirty",
  "repository-ahead",
  "repository-behind",
  "repository-diverged",
  "default-branch-mismatch",
  "repository-not-allowlisted",
  "insufficient-repository-permission",
  "issue-closed-before-run",
  "issue-became-pull-request",
  "issue-identity-mismatch",
  "issue-state-changed-during-run",
  "protected-path-changed",
  "diff-budget-exceeded",
  "secret-like-file-added",
  "submodule-change-detected",
  "symlink-escape-detected",
  "change-outside-repository",
  "no-changes-produced",
  "worktree-preserved-for-safety",
  "protected-path-config-invalid",
  "state-root-unavailable",
  "preserved-worktree-missing",
  "preserved-worktree-ownership-mismatch",
  "preserved-worktree-head-mismatch",
  "preserved-worktree-drift",
  "preserved-worktree-invalid-state",
  "verification-command-missing",
  "verification-environment-missing",
  "verification-failed",
  "toolchain-dependency-missing",
  "git-identity-missing",
]);

/** Successful M-11b terminal reason code. */
export const IMPLEMENTED_REASON_CODE = "issue-implemented";
/** Dry-run reason code when every read-only eligibility check passes. */
export const DRY_RUN_ELIGIBLE_REASON_CODE = "eligible-for-workspace-write";

/** @type {readonly string[]} */
export const FAILED_REASON_CODES = Object.freeze([
  "worktree-setup-failed",
  "codex-spawn-failed",
  "codex-timeout",
  "codex-output-invalid",
  "codex-output-too-large",
  "codex-exited-nonzero",
  "codex-terminated-by-signal",
  "git-command-failed",
  "commit-failed",
  "claim-update-failed",
  "github-label-update-failed",
  "write-label-configuration-incomplete",
  "worktree-root-unavailable",
  "internal-error",
]);
