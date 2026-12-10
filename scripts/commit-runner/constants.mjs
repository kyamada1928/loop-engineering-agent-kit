/**
 * M-11c local branch + commit runner constants.
 * Contract source: docs/adr/ADR-0003-workspace-write-branch-pr-lifecycle.md
 *
 * M-11c never pushes and never creates a pull request. Everything it does is
 * local to the preserved M-11b worktree and to the write claim.
 */

import {
  BLOCKED_REASON_CODES,
  DIFF_BUDGET,
  FAILED_REASON_CODES,
  GITHUB_REPO_PATTERN,
  IMPLEMENTING_LABEL,
  OWNER_NAME_PATTERN,
  RUN_ID_PATTERN,
  SCHEMA_VERSION,
  implementationBranchName,
} from "../write-runner/constants.mjs";

export {
  BLOCKED_REASON_CODES,
  DIFF_BUDGET,
  FAILED_REASON_CODES,
  GITHUB_REPO_PATTERN,
  IMPLEMENTING_LABEL,
  OWNER_NAME_PATTERN,
  RUN_ID_PATTERN,
  SCHEMA_VERSION,
  implementationBranchName,
};

/** Local commit stays inert unless this environment variable is exactly "1". */
export const KILL_SWITCH_ENV = "AGENT_KIT_ENABLE_LOCAL_COMMIT";
export const KILL_SWITCH_ENABLED_VALUE = "1";

/**
 * The same M-8 global execution lock the M-11b runner uses, so branch creation
 * and commit can never run beside a workspace-write run. Only the recorded
 * action differs.
 */
export const LOCK_ACTION = "issue-local-commit";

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

/** Successful M-11c terminal reason code. */
export const COMMITTED_REASON_CODE = "issue-committed";
/** Dry-run reason code when every read-only handoff check passes. */
export const DRY_RUN_ELIGIBLE_REASON_CODE = "eligible-for-local-commit";

/**
 * Fixed commit message. Never derived from the Issue title or body.
 * @param {number} issueNumber
 */
export function commitMessage(issueNumber) {
  if (typeof issueNumber !== "number" || !Number.isInteger(issueNumber) || issueNumber < 1) {
    throw new Error("Issue number must be a positive integer");
  }
  return `feat: implement issue #${issueNumber}`;
}

/** Timeout for a single Git invocation made by the commit runner. */
export const GIT_TIMEOUT_MS = 2 * 60 * 1000;
/** Timeout for `git commit` specifically, which may run local hooks. */
export const COMMIT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Structured verification contract. Free-form `commands.*` shell strings from
 * `.agent-kit.yml` are deliberately not executed: only `verificationCommands`
 * with an explicit argv array can run.
 */
export const VERIFICATION_CONFIG_KEY = "verificationCommands";
export const VERIFICATION_MAX_COMMANDS = 8;
export const VERIFICATION_MAX_ARGS = 32;
export const VERIFICATION_MAX_ARG_LENGTH = 256;
export const VERIFICATION_MAX_ID_LENGTH = 64;
export const VERIFICATION_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
export const VERIFICATION_TOTAL_TIMEOUT_MS = 30 * 60 * 1000;
export const VERIFICATION_OUTPUT_MAX_BYTES = 32 * 1024 * 1024;

/** `id` is used only in the result JSON, so it stays a short safe token. */
export const VERIFICATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Allowed `argv[0]` basenames. Anything else must be an absolute path that
 * resolves inside the worktree, so no interpreter or shell outside this list
 * can be reached through project config.
 * @type {readonly string[]}
 */
export const VERIFICATION_ALLOWED_BASENAMES = Object.freeze([
  "npm",
  "npx",
  "node",
  "yarn",
  "pnpm",
  "bun",
  "swift",
  "xcodebuild",
  "cargo",
  "go",
  "python3",
  "python",
]);

/**
 * Environment variables a verification command may inherit. Everything else,
 * including tokens and agent-kit configuration, is dropped.
 * @type {readonly string[]}
 */
export const VERIFICATION_ENV_PASSTHROUGH = Object.freeze(["PATH", "HOME", "TMPDIR", "LANG"]);

/**
 * Allowlist for the single JSON line printed on stdout. Absolute paths, Issue
 * text, changed path lists, and verification output are never printed.
 * @type {readonly string[]}
 */
export const COMMIT_RUNNER_RESULT_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "repoKey",
  "issueNumber",
  "dryRun",
  "eligible",
  "result",
  "reasonCode",
  "lockAcquired",
  "writeClaimState",
  "issueStateTransition",
  "branchCreated",
  "branchName",
  "commitCreated",
  "commitSha",
  "verificationCommandCount",
  "verificationPassed",
  "changedFileCount",
  "addedLines",
  "deletedLines",
  "changeSetDigest",
  "worktreePreserved",
  "pushed",
]);
