import {
  BLOCKED_REASON_CODES,
  FAILED_REASON_CODES,
  IMPLEMENTING_LABEL,
  PR_OPEN_LABEL,
  SCHEMA_VERSION,
  implementationBranchName,
} from "../write-runner/constants.mjs";

export {
  BLOCKED_REASON_CODES,
  FAILED_REASON_CODES,
  IMPLEMENTING_LABEL,
  PR_OPEN_LABEL,
  SCHEMA_VERSION,
  implementationBranchName,
};

export const KILL_SWITCH_ENV = "AGENT_KIT_ENABLE_REMOTE_PUBLISH";
export const KILL_SWITCH_ENABLED_VALUE = "1";
export const LOCK_ACTION = "issue-remote-publish";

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

export const PUSHED_REASON_CODE = "issue-pushed";
export const PR_OPEN_REASON_CODE = "issue-pr-open";
export const DRY_RUN_ELIGIBLE_REASON_CODE = "eligible-for-remote-publish";

/** @type {readonly string[]} */
export const PUBLISH_RUNNER_RESULT_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "runId",
  "repoKey",
  "issueNumber",
  "dryRun",
  "result",
  "reasonCode",
  "claimState",
  "issueState",
  "pushAttempted",
  "pushSucceeded",
  "draftPrCreated",
  "pullRequestNumber",
]);
