import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { runTelegramNotify } from "../telegram-notify/run.mjs";
import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import {
  EX_BLOCKED,
  EX_BRIDGE,
  EX_CLAIM_CONFLICT,
  EX_CLAIM_TERMINAL,
  EX_CONFIG,
  EX_GITHUB,
  EX_INTERNAL,
  EX_LABEL_LIFECYCLE,
  EX_LOCK_CONFLICT,
  EX_OK,
  EX_PREFLIGHT,
  EX_USAGE,
  FAILED_LABEL,
  RUNNING_LABEL,
  SCHEMA_VERSION,
} from "./constants.mjs";
import { parseScannerArgs } from "./cli.mjs";
import { acquireDispatchLock } from "./dispatch-lock.mjs";
import { createIssueClaim, rebindStaleRunningClaim, recoveryAttemptCountFrom, updateIssueClaim } from "./claim.mjs";
import { invokeDedicatedBridge } from "./bridge.mjs";
import { classifyBridgeOutcome, classifyPreBridgeFailure } from "./classify.mjs";
import { githubIdentityPreflight, listOpenIssues, readOriginUrl } from "./github.mjs";
import {
  assertAgentLabelsConfigured,
  fetchIssue,
  inspectIssueAfterBridge,
  revalidateClaimedIssue,
  transitionIssueAgentLabel,
  TERMINAL_LABELS as LABEL_TERMINALS,
} from "./labels.mjs";
import { syncRepositoryBeforeClaim } from "./repository-sync.mjs";
import { selectEligibleIssue } from "./select.mjs";
import { findStaleRunningIssue, recoveryAttemptsExhausted, resumableRunningOutcome } from "./stale-running.mjs";
import { kitRepositoryRoot, validateStateRoot } from "./state-root.mjs";
import { randomUUID } from "node:crypto";
import { writeClaimExists } from "../write-runner/claim.mjs";

export class ScannerError extends Error {
  /**
   * @param {string} message
   * @param {number} exitCode
   * @param {string} [reasonCode]
   */
  constructor(message, exitCode, reasonCode) {
    super(message);
    this.name = "ScannerError";
    this.exitCode = exitCode;
    this.reasonCode = reasonCode;
  }
}

/**
 * @param {object} partial
 */
function baseResult(partial) {
  return {
    schemaVersion: SCHEMA_VERSION,
    candidateFound: false,
    candidateIssueNumber: null,
    eligibilityResult: "not-found",
    reasonCode: "no-eligible-issue",
    dryRun: false,
    dispatchLockAcquired: false,
    claimCreated: false,
    issueStateTransition: "none",
    bridgeInvoked: false,
    bridgeExitCode: null,
    claimState: null,
    ...partial,
  };
}

/**
 * @param {{
 *   repoKey: string,
 *   dryRun?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   execText?: Parameters<typeof listOpenIssues>[0]["execText"],
 *   now?: () => Date,
 *   runId?: string,
 *   invokeBridge?: typeof invokeDedicatedBridge,
 *   kitRoot?: string,
 * }} options
 */
export function runIssueScan(options) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const dryRun = Boolean(options.dryRun);
  const runId = options.runId ?? randomUUID();
  const invokeBridge = options.invokeBridge ?? invokeDedicatedBridge;
  const kitRoot = options.kitRoot ?? kitRepositoryRoot();

  let repoPath;
  try {
    repoPath = resolveRepoFromMap(options.repoKey, env);
  } catch (error) {
    throw new ScannerError(error instanceof Error ? error.message : String(error), EX_CONFIG);
  }

  let originUrl;
  try {
    originUrl = readOriginUrl({ repoPath, execText: options.execText, env });
  } catch (error) {
    throw new ScannerError(error instanceof Error ? error.message : String(error), EX_PREFLIGHT);
  }

  let githubRepo;
  try {
    githubRepo = parseGitHubRepo(originUrl);
  } catch (error) {
    throw new ScannerError(error instanceof Error ? error.message : String(error), EX_PREFLIGHT);
  }

  try {
    githubIdentityPreflight({ githubRepo, execText: options.execText, env });
  } catch (error) {
    throw new ScannerError(error instanceof Error ? error.message : String(error), EX_PREFLIGHT);
  }

  if (dryRun) {
    const selection = selectIssues({ githubRepo, execText: options.execText, env });
    return baseResult({
      timestamp: now().toISOString(),
      repoKey: options.repoKey,
      candidateFound: selection.candidateFound,
      candidateIssueNumber: selection.candidateIssueNumber,
      eligibilityResult: selection.eligibilityResult,
      reasonCode: selection.reasonCode,
      dryRun: true,
      dispatchLockAcquired: false,
      claimCreated: false,
      issueStateTransition: "none",
      bridgeInvoked: false,
      bridgeExitCode: null,
      claimState: null,
    });
  }

  let stateRoot;
  try {
    stateRoot = validateStateRoot(env, {
      sourceRepo: repoPath,
      allowedReposText: env.AGENT_KIT_ALLOWED_REPOS,
      kitRoot,
    });
  } catch (error) {
    throw new ScannerError(error instanceof Error ? error.message : String(error), EX_CONFIG);
  }

  let lock;
  try {
    lock = acquireDispatchLock({
      stateRoot,
      runId,
      now: now(),
      recoverStale: true,
      isPidAlive: options.isPidAlive,
    });
  } catch (error) {
    throw new ScannerError(
      error instanceof Error ? error.message : String(error),
      EX_LOCK_CONFLICT,
      "scanner-dispatch-lock-held",
    );
  }

  try {
    let items;
    try {
      items = listOpenIssues({ githubRepo, execText: options.execText, env });
    } catch (error) {
      throw new ScannerError(error instanceof Error ? error.message : String(error), EX_GITHUB);
    }
    let stale;
    try {
      stale = findStaleRunningIssue({
        stateRoot,
        githubRepo,
        items,
        now: now(),
        isPidAlive: options.isPidAlive,
        onEvent: options.onStaleRunningEvent,
        fetchIssue: (issueNumber) =>
          fetchIssue({
            githubRepo,
            issueNumber,
            execText: options.execText,
            env,
          }),
        writeClaimExists: (claimOptions) => {
          try {
            return writeClaimExists(claimOptions);
          } catch {
            return true;
          }
        },
      });
    } catch (error) {
      throw new ScannerError(error instanceof Error ? error.message : String(error), EX_INTERNAL);
    }
    let selection;
    try {
      selection = stale.candidateFound ? stale : selectEligibleIssue(items);
    } catch (error) {
      throw new ScannerError(error instanceof Error ? error.message : String(error), EX_GITHUB);
    }
    if (!selection.candidateFound) {
      return baseResult({
        timestamp: now().toISOString(),
        repoKey: options.repoKey,
        candidateFound: false,
        candidateIssueNumber: null,
        eligibilityResult: "not-found",
        reasonCode: "no-eligible-issue",
        dryRun: false,
        dispatchLockAcquired: true,
        claimCreated: false,
      });
    }

    try {
      assertAgentLabelsConfigured({ githubRepo, execText: options.execText, env });
    } catch (error) {
      const reasonCode =
        error && typeof error === "object" && "reasonCode" in error
          ? /** @type {{ reasonCode?: string }} */ (error).reasonCode
          : "agent-label-configuration-incomplete";
      throw new ScannerError(
        error instanceof Error ? error.message : String(error),
        EX_LABEL_LIFECYCLE,
        reasonCode ?? "agent-label-configuration-incomplete",
      );
    }

    if (stale.candidateFound) {
      return resumeStaleRunningClaim({
        stateRoot,
        githubRepo,
        issueNumber: stale.candidateIssueNumber,
        claim: stale.claim,
        now,
        repoKey: options.repoKey,
        execText: options.execText,
        env,
        invokeBridge,
        kitRoot,
        onEvent: options.onStaleRunningEvent,
      });
    }

    const repositorySync = (options.syncRepository ?? syncRepositoryBeforeClaim)({
      repoPath,
      execText: options.execText,
      env,
    });
    options.onRepositorySync?.({
      event: repositorySync.action === "skipped" ? "repository-sync-skipped" : `repository-${repositorySync.action}`,
      repository: githubRepo,
      issueNumber: selection.candidateIssueNumber,
      runId,
      reason: repositorySync.reasonCode,
    });

    try {
      createIssueClaim({
        stateRoot,
        githubRepo,
        issueNumber: selection.candidateIssueNumber,
        runId,
        now: now(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("already claimed")) {
        throw new ScannerError(message, EX_CLAIM_CONFLICT, "issue-already-claimed");
      }
      throw new ScannerError(message, EX_INTERNAL);
    }

    let issue;
    try {
      issue = fetchIssue({
        githubRepo,
        issueNumber: selection.candidateIssueNumber,
        execText: options.execText,
        env,
      });
    } catch (error) {
      const reasonCode =
        error && typeof error === "object" && "reasonCode" in error
          ? /** @type {{ reasonCode: string }} */ (error).reasonCode
          : "issue-not-found-before-run";
      return finalizePreBridgeStop({
        stateRoot,
        githubRepo,
        issueNumber: selection.candidateIssueNumber,
        runId,
        now,
        repoKey: options.repoKey,
        reasonCode,
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const recheck = revalidateClaimedIssue({
      issue,
      expectedIssueNumber: selection.candidateIssueNumber,
      githubRepo,
    });
    if (!recheck.ok) {
      return finalizePreBridgeStop({
        stateRoot,
        githubRepo,
        issueNumber: selection.candidateIssueNumber,
        runId,
        now,
        repoKey: options.repoKey,
        reasonCode: recheck.reasonCode,
        message: `Issue revalidation failed: ${recheck.reasonCode}`,
      });
    }

    try {
      transitionIssueAgentLabel({
        githubRepo,
        issueNumber: selection.candidateIssueNumber,
        currentLabels: issue.labels,
        targetAgentLabel: RUNNING_LABEL,
        execText: options.execText,
        env,
      });
    } catch (error) {
      try {
        updateIssueClaim({
          stateRoot,
          githubRepo,
          issueNumber: selection.candidateIssueNumber,
          expectedRunId: runId,
          toState: "failed",
          now: now(),
          patch: {
            finishedAt: now().toISOString(),
            result: "failed",
            reasonCode: "github-label-update-failed",
          },
        });
      } catch {
        throw new ScannerError(
          error instanceof Error ? error.message : String(error),
          EX_CLAIM_TERMINAL,
          "claim-update-failed",
        );
      }
      throw new ScannerError(
        error instanceof Error ? error.message : String(error),
        EX_LABEL_LIFECYCLE,
        "github-label-update-failed",
      );
    }

    try {
      updateIssueClaim({
        stateRoot,
        githubRepo,
        issueNumber: selection.candidateIssueNumber,
        expectedRunId: runId,
        toState: "running",
        now: now(),
        patch: { startedAt: now().toISOString() },
      });
    } catch (error) {
      throw new ScannerError(
        error instanceof Error ? error.message : String(error),
        EX_CLAIM_TERMINAL,
        "claim-update-failed",
      );
    }

    return invokeBridgeAndFinalize({
      stateRoot,
      githubRepo,
      issueNumber: selection.candidateIssueNumber,
      runId,
      now,
      repoKey: options.repoKey,
      execText: options.execText,
      env,
      invokeBridge,
      kitRoot,
      transitionPrefix: "ready-to-running-to-",
      claimCreated: true,
    });
  } finally {
    if (lock) lock.release();
  }
}

function invokeBridgeAndFinalize(options) {
  let bridgeInvocation;
  try {
    bridgeInvocation = options.invokeBridge({
      repoKey: options.repoKey,
      issueNumber: options.issueNumber,
      env: options.env,
      kitRoot: options.kitRoot,
    });
  } catch (error) {
    const reasonCode =
      error && typeof error === "object" && "reasonCode" in error
        ? /** @type {{ reasonCode: string }} */ (error).reasonCode
        : "bridge-spawn-failed";
    return finalizeTerminal({
      ...options,
      outcome: "failed",
      reasonCode,
      result: "failed",
      bridgeExitCode: null,
      bridgeInvoked: true,
      transition: `${options.transitionPrefix}failed`,
      runnerExitCode: null,
      cleanupResult: undefined,
    });
  }

  const classified = classifyBridgeOutcome({
    bridgeExitCode: bridgeInvocation.exitCode,
    bridgeResult: bridgeInvocation.result,
  });

  let after;
  try {
    after = fetchIssue({
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      execText: options.execText,
      env: options.env,
    });
  } catch {
    return finalizeTerminal({
      ...options,
      outcome: "failed",
      reasonCode: "issue-not-found-before-run",
      result: "failed",
      bridgeExitCode: bridgeInvocation.exitCode,
      bridgeInvoked: true,
      transition: `${options.transitionPrefix}failed`,
      runnerExitCode: bridgeInvocation.result.runnerExitCode,
      cleanupResult:
        typeof bridgeInvocation.result.cleanupResult === "string"
          ? bridgeInvocation.result.cleanupResult
          : undefined,
      skipIssueUpdate: true,
    });
  }

  const post = inspectIssueAfterBridge(after, options.issueNumber);
  let outcome = classified.outcome;
  let reasonCode = classified.reasonCode;
  let result = classified.result;
  let transitionSuffix = outcome;
  if (post.action === "blocked") {
    outcome = "blocked";
    reasonCode = post.reasonCode;
    result = "blocked";
    transitionSuffix = "blocked";
  } else if (post.action === "fail-closed") {
    outcome = "failed";
    reasonCode = post.reasonCode;
    result = "failed";
    transitionSuffix = "failed";
  } else if (outcome === "analyzed" && post.action !== "continue") {
    outcome = "failed";
    reasonCode = "unexpected-runner-exit";
    result = "failed";
    transitionSuffix = "failed";
  }

  return finalizeTerminal({
    ...options,
    outcome,
    reasonCode,
    result,
    bridgeExitCode: bridgeInvocation.exitCode,
    bridgeInvoked: true,
    transition: `${options.transitionPrefix}${transitionSuffix}`,
    runnerExitCode: bridgeInvocation.result.runnerExitCode,
    cleanupResult: classified.cleanupResult,
    currentLabels: post.action === "continue" ? post.labels : after.labels,
    skipIssueUpdate: post.action !== "continue" && post.action !== "blocked",
  });
}

function resumeStaleRunningClaim(options) {
  const claim = options.claim;
  let issue;
  try {
    issue = fetchIssue({
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      execText: options.execText,
      env: options.env,
    });
  } catch (error) {
    return finalizePreBridgeStop({
      stateRoot: options.stateRoot,
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      now: options.now,
      repoKey: options.repoKey,
      reasonCode: "issue-not-found-before-run",
      message: error instanceof Error ? error.message : String(error),
      claimCreated: false,
    });
  }

  const observed = issue.isPullRequest ? "pr-open" : resumableRunningOutcome(issue.labels);
  if (observed === "ambiguous" || (observed === "ready" && claim.state !== "claimed")) {
    options.onEvent?.({
      event: "stale-running-failed",
      repository: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      reason: "invalid-agent-label-state",
    });
    return finalizeTerminal({
      stateRoot: options.stateRoot,
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      now: options.now,
      repoKey: options.repoKey,
      execText: options.execText,
      env: options.env,
      outcome: "failed",
      reasonCode: "invalid-agent-label-state",
      result: "failed",
      bridgeExitCode: null,
      bridgeInvoked: false,
      transition: "running-to-failed",
      runnerExitCode: null,
      skipIssueUpdate: true,
      claimCreated: false,
    });
  }

  if (observed === "analyzed" || observed === "blocked" || observed === "failed" || observed === "pr-open" || observed === "done") {
    const outcome = observed === "pr-open" || observed === "done" ? "analyzed" : observed;
    const reasonCode = observed === "analyzed" ? "issue-analyzed" : `stale-running-reconciled-${observed}`;
    options.onEvent?.({
      event: "stale-running-recovered",
      repository: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      reason: reasonCode,
    });
    return finalizeTerminal({
      stateRoot: options.stateRoot,
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      now: options.now,
      repoKey: options.repoKey,
      execText: options.execText,
      env: options.env,
      outcome,
      reasonCode,
      result: outcome === "analyzed" ? "analyzed" : observed,
      bridgeExitCode: null,
      bridgeInvoked: false,
      transition: `running-to-${outcome}`,
      runnerExitCode: null,
      skipIssueUpdate: true,
      claimCreated: false,
    });
  }

  if (recoveryAttemptsExhausted(claim)) {
    options.onEvent?.({
      event: "stale-running-failed",
      repository: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      reason: "stale-running-unrecoverable",
    });
    return finalizeTerminal({
      stateRoot: options.stateRoot,
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      now: options.now,
      repoKey: options.repoKey,
      execText: options.execText,
      env: options.env,
      outcome: "failed",
      reasonCode: "stale-running-unrecoverable",
      result: "failed",
      bridgeExitCode: null,
      bridgeInvoked: false,
      transition: "running-to-failed",
      runnerExitCode: null,
      currentLabels: issue.labels,
      claimCreated: false,
    });
  }

  options.onEvent?.({
    event: "stale-running-recovering",
    repository: options.githubRepo,
    issueNumber: options.issueNumber,
    runId: claim.runId,
    reason: "dead-pid-stale-lease",
  });
  try {
    if (claim.state === "claimed") {
      if (observed === "ready") {
        transitionIssueAgentLabel({
          githubRepo: options.githubRepo,
          issueNumber: options.issueNumber,
          currentLabels: issue.labels,
          targetAgentLabel: RUNNING_LABEL,
          execText: options.execText,
          env: options.env,
        });
      }
      updateIssueClaim({
        stateRoot: options.stateRoot,
        githubRepo: options.githubRepo,
        issueNumber: options.issueNumber,
        expectedRunId: claim.runId,
        toState: "running",
        now: options.now(),
        patch: {
          pid: process.pid,
          startedAt: options.now().toISOString(),
          recoveryAttemptCount: recoveryAttemptCountFrom(claim) + 1,
          lastRecoveryAt: options.now().toISOString(),
          lastError: "stale-running-resumed",
        },
      });
    } else {
      rebindStaleRunningClaim({
        stateRoot: options.stateRoot,
        githubRepo: options.githubRepo,
        issueNumber: options.issueNumber,
        expectedRunId: claim.runId,
        now: options.now(),
        lastError: "stale-running-resumed",
      });
    }
  } catch (error) {
    options.onEvent?.({
      event: "stale-running-failed",
      repository: options.githubRepo,
      issueNumber: options.issueNumber,
      runId: claim.runId,
      reason: "claim-update-failed",
    });
    throw new ScannerError(
      error instanceof Error ? error.message : String(error),
      EX_CLAIM_TERMINAL,
      "claim-update-failed",
    );
  }

  const result = invokeBridgeAndFinalize({
    stateRoot: options.stateRoot,
    githubRepo: options.githubRepo,
    issueNumber: options.issueNumber,
    runId: claim.runId,
    now: options.now,
    repoKey: options.repoKey,
    execText: options.execText,
    env: options.env,
    invokeBridge: options.invokeBridge,
    kitRoot: options.kitRoot,
    transitionPrefix: "running-to-",
    claimCreated: false,
  });
  options.onEvent?.({
    event: result.reasonCode === "issue-analyzed" || result.claimState === "analyzed" ? "stale-running-recovered" : "stale-running-failed",
    repository: options.githubRepo,
    issueNumber: options.issueNumber,
    runId: claim.runId,
    reason: result.reasonCode ?? "stale-running-resumed",
  });
  return result;
}

/**
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   runId: string,
 *   now: () => Date,
 *   repoKey: string,
 *   reasonCode: string,
 *   message: string,
 * }} options
 */
function finalizePreBridgeStop(options) {
  const classified = classifyPreBridgeFailure(options.reasonCode);
  try {
    updateIssueClaim({
      stateRoot: options.stateRoot,
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      expectedRunId: options.runId,
      toState: classified.outcome,
      now: options.now(),
      patch: {
        finishedAt: options.now().toISOString(),
        result: classified.result,
        reasonCode: classified.reasonCode,
      },
    });
  } catch (error) {
    throw new ScannerError(
      error instanceof Error ? error.message : String(error),
      EX_CLAIM_TERMINAL,
      "claim-update-failed",
    );
  }
  const output = baseResult({
    timestamp: options.now().toISOString(),
    repoKey: options.repoKey,
    candidateFound: true,
    candidateIssueNumber: options.issueNumber,
    eligibilityResult: "eligible",
    reasonCode: classified.reasonCode,
    dryRun: false,
    dispatchLockAcquired: true,
    claimCreated: options.claimCreated !== false,
    issueStateTransition: "none",
    bridgeInvoked: false,
    bridgeExitCode: null,
    claimState: classified.outcome,
  });
  notifyBestEffort(options);
  return output;
}

/**
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   runId: string,
 *   now: () => Date,
 *   repoKey: string,
 *   execText?: Parameters<typeof listOpenIssues>[0]["execText"],
 *   env?: NodeJS.ProcessEnv,
 *   outcome: "analyzed" | "blocked" | "failed",
 *   reasonCode: string,
 *   result: string,
 *   bridgeExitCode: number | null,
 *   bridgeInvoked: boolean,
 *   transition: string,
 *   runnerExitCode: number | null,
 *   cleanupResult?: string,
 *   currentLabels?: string[],
 *   skipIssueUpdate?: boolean,
 * }} options
 */
function finalizeTerminal(options) {
  const targetLabel =
    options.outcome === "analyzed"
      ? LABEL_TERMINALS.analyzed
      : options.outcome === "blocked"
        ? LABEL_TERMINALS.blocked
        : FAILED_LABEL;

  if (!options.skipIssueUpdate) {
    try {
      const labels =
        options.currentLabels ??
        fetchIssue({
          githubRepo: options.githubRepo,
          issueNumber: options.issueNumber,
          execText: options.execText,
          env: options.env,
        }).labels;
      transitionIssueAgentLabel({
        githubRepo: options.githubRepo,
        issueNumber: options.issueNumber,
        currentLabels: labels,
        targetAgentLabel: targetLabel,
        execText: options.execText,
        env: options.env,
      });
    } catch (error) {
      try {
        updateIssueClaim({
          stateRoot: options.stateRoot,
          githubRepo: options.githubRepo,
          issueNumber: options.issueNumber,
          expectedRunId: options.runId,
          toState: "failed",
          now: options.now(),
          patch: {
            finishedAt: options.now().toISOString(),
            result: "failed",
            reasonCode: "github-label-update-failed",
            runnerExitCode:
              typeof options.runnerExitCode === "number" ? options.runnerExitCode : undefined,
            cleanupResult: options.cleanupResult,
          },
        });
      } catch {
        throw new ScannerError(
          error instanceof Error ? error.message : String(error),
          EX_CLAIM_TERMINAL,
          "claim-update-failed",
        );
      }
      throw new ScannerError(
        error instanceof Error ? error.message : String(error),
        EX_LABEL_LIFECYCLE,
        "github-label-update-failed",
      );
    }
  }

  try {
    updateIssueClaim({
      stateRoot: options.stateRoot,
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
      expectedRunId: options.runId,
      toState: options.outcome,
      now: options.now(),
      patch: {
        finishedAt: options.now().toISOString(),
        result: options.result,
        reasonCode: options.reasonCode,
        runnerExitCode: typeof options.runnerExitCode === "number" ? options.runnerExitCode : undefined,
        cleanupResult: options.cleanupResult,
      },
    });
  } catch (error) {
    throw new ScannerError(
      error instanceof Error ? error.message : String(error),
      EX_CLAIM_TERMINAL,
      "claim-update-failed",
    );
  }

  const output = baseResult({
    timestamp: options.now().toISOString(),
    repoKey: options.repoKey,
    candidateFound: true,
    candidateIssueNumber: options.issueNumber,
    eligibilityResult: "eligible",
    reasonCode: options.reasonCode,
    dryRun: false,
    dispatchLockAcquired: true,
    claimCreated: options.claimCreated !== false,
    issueStateTransition: options.transition,
    bridgeInvoked: options.bridgeInvoked,
    bridgeExitCode: options.bridgeExitCode,
    claimState: options.outcome,
  });
  notifyBestEffort(options);
  return output;
}

function notifyBestEffort(options) {
  runTelegramNotify({
    repoKey: options.repoKey,
    issueNumber: options.issueNumber,
    env: options.env ?? process.env,
    execText: options.execText,
    now: options.now,
  }).catch(() => {});
}

/**
 * @param {{
 *   githubRepo: string,
 *   execText?: Parameters<typeof listOpenIssues>[0]["execText"],
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
function selectIssues(options) {
  let items;
  try {
    items = listOpenIssues({
      githubRepo: options.githubRepo,
      execText: options.execText,
      env: options.env,
    });
  } catch (error) {
    throw new ScannerError(error instanceof Error ? error.message : String(error), EX_GITHUB);
  }
  try {
    return selectEligibleIssue(items);
  } catch (error) {
    throw new ScannerError(error instanceof Error ? error.message : String(error), EX_GITHUB);
  }
}

/**
 * Map a successful scanner result object to a process exit code.
 * analyzed / no-eligible / dry-run → 0
 * blocked → EX_BLOCKED (11)
 * failed terminal → EX_BRIDGE (9)
 * @param {ReturnType<typeof baseResult>} result
 */
export function exitCodeForResult(result) {
  if (result.dryRun) return EX_OK;
  if (result.reasonCode === "no-eligible-issue") return EX_OK;
  if (result.claimState === "analyzed" || result.reasonCode === "issue-analyzed") return EX_OK;
  if (result.claimState === "blocked") return EX_BLOCKED;
  if (result.claimState === "failed") return EX_BRIDGE;
  return EX_OK;
}

/**
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   execText?: Parameters<typeof listOpenIssues>[0]["execText"],
 *   now?: () => Date,
 *   runId?: string,
 *   invokeBridge?: typeof invokeDedicatedBridge,
 *   kitRoot?: string,
 *   stdout?: (line: string) => void,
 *   stderr?: (line: string) => void,
 * }} [deps]
 */
export function main(argv, deps = {}) {
  const writeOut = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const writeErr = deps.stderr ?? ((line) => console.error(line));

  let parsed;
  try {
    parsed = parseScannerArgs(argv);
  } catch (error) {
    writeErr(error instanceof Error ? error.message : String(error));
    return EX_USAGE;
  }

  try {
    const result = runIssueScan({
      repoKey: parsed.repoKey,
      dryRun: parsed.dryRun,
      env: deps.env ?? process.env,
      execText: deps.execText,
      now: deps.now,
      runId: deps.runId,
      invokeBridge: deps.invokeBridge,
      kitRoot: deps.kitRoot,
      isPidAlive: deps.isPidAlive,
    });
    writeOut(JSON.stringify(result));
    return exitCodeForResult(result);
  } catch (error) {
    if (error instanceof ScannerError) {
      writeOut(
        JSON.stringify(
          baseResult({
            timestamp: (deps.now ?? (() => new Date()))().toISOString(),
            repoKey: parsed.repoKey,
            reasonCode: error.reasonCode ?? "scanner-error",
            dryRun: parsed.dryRun,
          }),
        ),
      );
      writeErr(error.message);
      return error.exitCode;
    }
    writeErr(error instanceof Error ? error.message : String(error));
    return EX_INTERNAL;
  }
}
