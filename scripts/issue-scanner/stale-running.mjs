import { DONE_LABEL, hasExactlyAgentState, PR_OPEN_LABEL } from "../agent-state-validator.mjs";
import {
  ANALYZED_LABEL,
  BLOCKED_LABEL,
  FAILED_LABEL,
  MAX_RUNNING_RECOVERY_ATTEMPTS,
  READY_LABEL,
  RUNNING_LABEL,
  STALE_RUNNING_MS,
} from "./constants.mjs";
import { listRecoverableIssueClaims, recoveryAttemptCountFrom } from "./claim.mjs";
import { isPidAlive as defaultIsPidAlive } from "./pid.mjs";
import { normalizeIssueItem } from "./select.mjs";

function claimLeaseStartedAt(metadata) {
  const stamp = metadata.startedAt ?? metadata.createdAt;
  return typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
}

function emit(onEvent, event) {
  if (typeof onEvent === "function") onEvent(event);
}

function laterLifecycleOutcome(issue) {
  if (issue?.isPullRequest) return "pr-open";
  return resumableRunningOutcome(issue?.labels ?? []);
}

function isReconcileOutcome(outcome) {
  return outcome === "analyzed" || outcome === "blocked" || outcome === "failed" || outcome === "pr-open" || outcome === "done";
}

/**
 * Independently inspect durable running claims for one Fleet-authorized repository.
 * GitHub `agent:ready` selection is not required to enter this candidate set.
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   items?: unknown[],
 *   now?: Date,
 *   isPidAlive?: typeof defaultIsPidAlive,
 *   writeClaimExists?: (options: { stateRoot: string, githubRepo: string, issueNumber: number }) => boolean,
 *   fetchIssue?: (issueNumber: number) => { number: number, state: string, labels: string[], isPullRequest: boolean },
 *   onEvent?: (event: Record<string, unknown>) => void,
 * }} options
 */
export function findStaleRunningIssue(options) {
  const now = options.now ?? new Date();
  const isAlive = options.isPidAlive ?? defaultIsPidAlive;
  const onEvent = options.onEvent;
  const issues = new Map();
  for (const item of options.items ?? []) {
    try {
      const issue = normalizeIssueItem(item);
      issues.set(issue.number, issue);
    } catch {
      continue;
    }
  }

  const stale = [];
  for (const { metadata } of listRecoverableIssueClaims(options.stateRoot, options.githubRepo)) {
    if (metadata.state !== "running" && metadata.state !== "claimed") continue;
    const baseEvent = {
      repository: options.githubRepo,
      issueNumber: metadata.issueNumber,
      runId: metadata.runId ?? null,
    };
    const alive = isAlive(metadata.pid);
    if (alive === true) {
      emit(onEvent, { event: "stale-running-live-worker", ...baseEvent, reason: "pid-alive" });
      continue;
    }
    if (alive !== false) {
      emit(onEvent, { event: "stale-running-failed", ...baseEvent, reason: "pid-unclear" });
      continue;
    }
    const started = claimLeaseStartedAt(metadata);
    if (Number.isNaN(started) || now.getTime() - started < STALE_RUNNING_MS) {
      emit(onEvent, { event: "stale-running-young-lease", ...baseEvent, reason: "lease-young" });
      continue;
    }
    let issue = issues.get(metadata.issueNumber);
    if (!issue && typeof options.fetchIssue === "function") {
      try {
        issue = options.fetchIssue(metadata.issueNumber);
      } catch {
        emit(onEvent, { event: "stale-running-failed", ...baseEvent, reason: "issue-fetch-failed" });
        continue;
      }
    }
    if (!issue || issue.state !== "OPEN") continue;
    if (options.writeClaimExists?.({ stateRoot: options.stateRoot, githubRepo: options.githubRepo, issueNumber: metadata.issueNumber })) {
      continue;
    }
    const running = hasExactlyAgentState(issue.labels, RUNNING_LABEL);
    const claimedReady = metadata.state === "claimed" && hasExactlyAgentState(issue.labels, READY_LABEL);
    const later = laterLifecycleOutcome(issue);
    if (!running && !claimedReady && !isReconcileOutcome(later)) continue;
    emit(onEvent, {
      event: "stale-running-candidate",
      ...baseEvent,
      reason: running || claimedReady ? "dead-pid-stale-lease" : "later-lifecycle",
    });
    stale.push(metadata);
  }

  stale.sort((left, right) => left.issueNumber - right.issueNumber);
  if (stale.length === 0) {
    return {
      candidateFound: false,
      candidateIssueNumber: null,
      eligibilityResult: "not-found",
      reasonCode: "no-eligible-issue",
      claim: null,
    };
  }
  return {
    candidateFound: true,
    candidateIssueNumber: stale[0].issueNumber,
    eligibilityResult: "eligible",
    reasonCode: "stale-running-claim-found",
    claim: stale[0],
  };
}

/**
 * @param {string[]} labels
 */
export function resumableRunningOutcome(labels) {
  if (hasExactlyAgentState(labels, READY_LABEL)) return "ready";
  if (hasExactlyAgentState(labels, RUNNING_LABEL)) return "retry";
  if (hasExactlyAgentState(labels, ANALYZED_LABEL)) return "analyzed";
  if (hasExactlyAgentState(labels, BLOCKED_LABEL)) return "blocked";
  if (hasExactlyAgentState(labels, FAILED_LABEL)) return "failed";
  if (hasExactlyAgentState(labels, PR_OPEN_LABEL)) return "pr-open";
  if (hasExactlyAgentState(labels, DONE_LABEL)) return "done";
  return "ambiguous";
}

/**
 * @param {unknown} metadata
 */
export function recoveryAttemptsExhausted(metadata) {
  return recoveryAttemptCountFrom(metadata) >= MAX_RUNNING_RECOVERY_ATTEMPTS;
}
