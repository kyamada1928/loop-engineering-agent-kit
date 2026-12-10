export const ATTEMPT_CLASSIFICATIONS = Object.freeze({
  NEW_WRITE: "NEW_WRITE",
  RESUMABLE_PRE_IMPLEMENTATION: "RESUMABLE_PRE_IMPLEMENTATION",
  RUNNING: "RUNNING",
  BLOCKED_ACTIVE_LOCK: "BLOCKED_ACTIVE_LOCK",
  BLOCKED_INTEGRITY: "BLOCKED_INTEGRITY",
  RECOVERY_REQUIRED: "RECOVERY_REQUIRED",
  IMPLEMENTED_PENDING_COMMIT: "IMPLEMENTED_PENDING_COMMIT",
  COMMITTED: "COMMITTED",
  PR_OPEN: "PR_OPEN",
  TERMINAL_SUCCESS: "TERMINAL_SUCCESS",
});

export const LOCK_CLASSIFICATIONS = Object.freeze({
  NONE: "NONE",
  ACTIVE_SAME_ATTEMPT: "ACTIVE_SAME_ATTEMPT",
  ACTIVE_OTHER_EXECUTOR: "ACTIVE_OTHER_EXECUTOR",
  STALE_SAME_ATTEMPT: "STALE_SAME_ATTEMPT",
  STALE_OTHER_ATTEMPT: "STALE_OTHER_ATTEMPT",
  MALFORMED: "MALFORMED",
  AMBIGUOUS: "AMBIGUOUS",
});

const CLAIM_OWNED_PENDING_RESUME_REASONS = new Set(["global-execution-lock-conflict"]);
const DEFAULT_STALE_MS = 15 * 60 * 1000;

function labels(issue) {
  return (issue?.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)).filter((name) => /^agent:/.test(name));
}

function result(fields) {
  return {
    classification: fields.classification,
    reasonCode: fields.reasonCode ?? null,
    allowedNextAction: fields.allowedNextAction ?? "NONE",
    lockClassification: fields.lockClassification ?? LOCK_CLASSIFICATIONS.NONE,
    runId: fields.runId ?? null,
    executionStage: fields.executionStage ?? null,
    resumeRunId: fields.resumeRunId ?? null,
    staleLockRecoverable: fields.staleLockRecoverable === true,
  };
}

export function classifyAttemptLock({ lock, githubRepo, issueNumber }) {
  if (!lock?.exists) return LOCK_CLASSIFICATIONS.NONE;
  if (lock.malformed) return LOCK_CLASSIFICATIONS.MALFORMED;
  const metadata = lock.metadata;
  if (
    !metadata ||
    metadata.schemaVersion !== 1 ||
    metadata.action !== "issue-workspace-write" ||
    typeof metadata.githubRepo !== "string" ||
    !Number.isInteger(metadata.issueNumber) ||
    !Number.isInteger(metadata.pid) ||
    metadata.pid <= 0 ||
    typeof metadata.startedAt !== "string" ||
    Number.isNaN(Date.parse(metadata.startedAt))
  ) {
    return LOCK_CLASSIFICATIONS.MALFORMED;
  }
  const sameAttempt = metadata.githubRepo === githubRepo && metadata.issueNumber === issueNumber;
  if (lock.pidAlive === true) return sameAttempt ? LOCK_CLASSIFICATIONS.ACTIVE_SAME_ATTEMPT : LOCK_CLASSIFICATIONS.ACTIVE_OTHER_EXECUTOR;
  if (lock.pidAlive === null || lock.stale !== true) return LOCK_CLASSIFICATIONS.AMBIGUOUS;
  return sameAttempt ? LOCK_CLASSIFICATIONS.STALE_SAME_ATTEMPT : LOCK_CLASSIFICATIONS.STALE_OTHER_ATTEMPT;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    return null;
  }
}

export function readGlobalLockState(env = process.env, now = new Date()) {
  let metadata;
  try {
    metadata = readLockMetadata(lockPath(env));
  } catch {
    return { exists: false };
  }
  const pidAlive = typeof metadata?.pid === "number" ? isPidAlive(metadata.pid) : null;
  const started = typeof metadata?.startedAt === "string" ? Date.parse(metadata.startedAt) : Number.NaN;
  return {
    exists: true,
    metadata,
    pidAlive,
    stale: pidAlive === false && !Number.isNaN(started) && now.getTime() - started >= DEFAULT_STALE_MS,
  };
}

export function evaluateWriteAttemptState(options) {
  const agentLabels = labels(options.issue);
  const claim = options.claim ?? null;
  const dispatch = options.dispatch ?? null;
  const lockClassification = classifyAttemptLock({ lock: options.lock, githubRepo: options.githubRepo, issueNumber: options.issueNumber });
  const base = { lockClassification, runId: claim?.runId, executionStage: claim?.executionStage };

  if (agentLabels.length === 1 && agentLabels[0] === "agent:done") {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.TERMINAL_SUCCESS, allowedNextAction: "NONE" });
  }

  if (!claim) {
    if (dispatch?.state === "pending" && agentLabels.length === 1 && agentLabels[0] === "agent:write-approved") {
      return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.NEW_WRITE, allowedNextAction: "START_NEW_ATTEMPT" });
    }
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "write-claim-missing" });
  }

  if (
    claim.repositoryOwner &&
    claim.repositoryName &&
    `${claim.repositoryOwner}/${claim.repositoryName}` !== options.githubRepo
  ) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "write-claim-identity-mismatch" });
  }
  if (claim.issueNumber !== undefined && claim.issueNumber !== options.issueNumber) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "write-claim-identity-mismatch" });
  }
  if (options.expectedRunId && claim.runId !== options.expectedRunId) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "write-claim-run-id-mismatch" });
  }

  if (claim.state === "merged") {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.TERMINAL_SUCCESS, allowedNextAction: "NONE" });
  }
  if (claim.pullRequestNumber !== undefined) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.PR_OPEN, allowedNextAction: "WAIT_FOR_REVIEW" });
  }
  if (claim.commitSha !== undefined || claim.state === "committed") {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.COMMITTED, allowedNextAction: "CONTINUE_POST_COMMIT" });
  }
  if (claim.state === "implemented") {
    if (agentLabels.length !== 1 || agentLabels[0] !== "agent:implementing") {
      return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "issue-not-implementing" });
    }
    if (dispatch?.state !== "processing") {
      return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "dispatch-not-post-implementation" });
    }
    return result({
      ...base,
      classification: ATTEMPT_CLASSIFICATIONS.IMPLEMENTED_PENDING_COMMIT,
      reasonCode: claim.reasonCode ?? "implemented-pending-commit",
      allowedNextAction: "CONTINUE_POST_IMPLEMENTATION",
      resumeRunId: claim.runId,
    });
  }
  if (claim.state !== "implementing") {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "write-claim-not-resumable" });
  }
  if (agentLabels.length !== 1 || agentLabels[0] !== "agent:implementing") {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "issue-not-implementing" });
  }
  if (dispatch?.state === "pending" && !CLAIM_OWNED_PENDING_RESUME_REASONS.has(dispatch.lastReasonCode)) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "pending-claim-reason-not-resumable" });
  }
  if (dispatch?.state !== "pending" && dispatch?.state !== "processing") {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_INTEGRITY, reasonCode: "dispatch-not-resumable" });
  }
  if (options.activeExecutor) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.RUNNING, allowedNextAction: "WAIT" });
  }
  if (lockClassification === LOCK_CLASSIFICATIONS.ACTIVE_SAME_ATTEMPT || lockClassification === LOCK_CLASSIFICATIONS.ACTIVE_OTHER_EXECUTOR) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_ACTIVE_LOCK, allowedNextAction: "WAIT" });
  }
  if (
    lockClassification === LOCK_CLASSIFICATIONS.STALE_OTHER_ATTEMPT ||
    lockClassification === LOCK_CLASSIFICATIONS.MALFORMED ||
    lockClassification === LOCK_CLASSIFICATIONS.AMBIGUOUS
  ) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.BLOCKED_ACTIVE_LOCK, allowedNextAction: "WAIT" });
  }
  if (options.worktree && options.worktree.clean === false) {
    return result({ ...base, classification: ATTEMPT_CLASSIFICATIONS.RECOVERY_REQUIRED, reasonCode: "interrupted-worktree-dirty" });
  }
  return result({
    ...base,
    classification: ATTEMPT_CLASSIFICATIONS.RESUMABLE_PRE_IMPLEMENTATION,
    allowedNextAction: "RESUME_EXISTING_ATTEMPT",
    resumeRunId: claim.runId,
    staleLockRecoverable: lockClassification === LOCK_CLASSIFICATIONS.STALE_SAME_ATTEMPT,
  });
}
import { lockPath, readLockMetadata } from "../codex-runner/lock.mjs";
