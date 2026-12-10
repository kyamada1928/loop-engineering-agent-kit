import {
  AGENT_STATE_LABELS,
  ANALYZED_LABEL,
  BLOCKED_LABEL,
  FAILED_LABEL,
  M10_REQUIRED_REPO_LABELS,
  READY_LABEL,
  RUNNING_LABEL,
} from "../agent-state-validator.mjs";

export const SCHEMA_VERSION = 1;
export const LOCK_SCHEMA_VERSION = 1;
export const CLAIM_SCHEMA_VERSION = 1;
export const BRIDGE_RESULT_SCHEMA_VERSION = 1;
/** Matches `scripts/openclaw-codex-run.mjs` inner runner `maxBuffer`. */
export const BRIDGE_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The scanner shares the unified eight-state label set so write labels are never
 * treated as ordinary labels, while only the five read-only labels must exist on
 * the repository.
 */
export {
  AGENT_STATE_LABELS,
  ANALYZED_LABEL,
  BLOCKED_LABEL,
  FAILED_LABEL,
  M10_REQUIRED_REPO_LABELS,
  READY_LABEL,
  RUNNING_LABEL,
};

/** @type {readonly string[]} */
export const CLAIM_STATES = Object.freeze(["claimed", "running", "analyzed", "blocked", "failed"]);

/** @type {Readonly<Record<string, readonly string[]>>} */
export const CLAIM_TRANSITIONS = Object.freeze({
  claimed: Object.freeze(["running", "blocked", "failed"]),
  running: Object.freeze(["analyzed", "blocked", "failed"]),
  analyzed: Object.freeze([]),
  blocked: Object.freeze([]),
  failed: Object.freeze([]),
});

export const EX_OK = 0;
export const EX_INTERNAL = 1;
export const EX_USAGE = 2;
export const EX_CONFIG = 3;
export const EX_PREFLIGHT = 4;
export const EX_GITHUB = 5;
export const EX_LOCK_CONFLICT = 6;
export const EX_CLAIM_CONFLICT = 7;
export const EX_LABEL_LIFECYCLE = 8;
export const EX_BRIDGE = 9;
export const EX_CLAIM_TERMINAL = 10;
/** Explicit non-zero for agent:blocked terminal outcomes. */
export const EX_BLOCKED = 11;

/** Dispatch lock / running-claim lease age before automatic stale recovery. */
export const STALE_RUNNING_MS = 15 * 60 * 1000;
/** Bounded automatic resumes of a dead agent:running claim before fail-closed escalation. */
export const MAX_RUNNING_RECOVERY_ATTEMPTS = 3;

export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const OWNER_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** @type {readonly string[]} */
export const LOCK_METADATA_FIELDS = Object.freeze(["schemaVersion", "runId", "pid", "createdAt", "state"]);

/** @type {readonly string[]} */
export const CLAIM_REQUIRED_FIELDS = Object.freeze([
  "schemaVersion",
  "runId",
  "pid",
  "createdAt",
  "state",
  "repositoryOwner",
  "repositoryName",
  "issueNumber",
]);

/** @type {readonly string[]} */
export const CLAIM_OPTIONAL_FIELDS = Object.freeze([
  "updatedAt",
  "startedAt",
  "finishedAt",
  "result",
  "reasonCode",
  "runnerExitCode",
  "cleanupResult",
  "recoveryAttemptCount",
  "lastRecoveryAt",
  "lastError",
]);

/** @type {readonly string[]} */
export const CLAIM_METADATA_FIELDS = Object.freeze([...CLAIM_REQUIRED_FIELDS, ...CLAIM_OPTIONAL_FIELDS]);

/** @type {readonly string[]} */
export const BRIDGE_RESULT_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "repoKey",
  "issueNumber",
  "dryRun",
  "runnerExitCode",
  "result",
  "cleanupResult",
  "worktreePreserved",
  "reasonCode",
]);

/** @type {readonly string[]} */
export const BRIDGE_KNOWN_RESULTS = Object.freeze([
  "runner-exited-zero",
  "runner-exited-nonzero",
  "failed-before-runner",
]);

/** @type {readonly string[]} */
export const BLOCKED_REASON_CODES = Object.freeze([
  "global-execution-lock-conflict",
  "repository-dirty",
  "default-branch-mismatch",
  "repository-ahead",
  "repository-behind",
  "repository-diverged",
  "issue-closed-during-run",
  "issue-state-changed-during-run",
  "cleanup-preserved-for-safety",
  "issue-closed-before-run",
  "issue-not-found-before-run",
  "issue-became-pull-request",
  "issue-no-longer-ready",
  "invalid-agent-label-state",
  "issue-identity-mismatch",
]);
