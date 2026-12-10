import { acquireGlobalLock } from "../codex-runner/lock.mjs";
import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import { githubIdentityPreflight, readOriginUrl, defaultExecText } from "../issue-scanner/github.mjs";
import { fetchIssue } from "../issue-scanner/labels.mjs";
import { kitRepositoryRoot, validateStateRoot } from "../issue-scanner/state-root.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { updateWriteClaim } from "../write-runner/claim.mjs";
import { inspectWorkspaceChanges } from "../write-runner/diff.mjs";
import {
  assertWriteLabelsConfigured,
  transitionToBlocked,
  transitionToFailed,
} from "../write-runner/labels.mjs";
import { createImplementationBranch } from "./branch.mjs";
import { parseCommitRunnerArgs } from "./cli.mjs";
import { commitChangeSet } from "./commit.mjs";
import {
  BLOCKED_REASON_CODES,
  COMMITTED_REASON_CODE,
  DRY_RUN_ELIGIBLE_REASON_CODE,
  EX_BLOCKED,
  EX_CLAIM_CONFLICT,
  EX_CLAIM_TERMINAL,
  EX_CONFIG,
  EX_FAILED,
  EX_GITHUB,
  EX_INTERNAL,
  EX_LABEL_LIFECYCLE,
  EX_LOCK_CONFLICT,
  EX_OK,
  EX_PREFLIGHT,
  EX_USAGE,
  FAILED_REASON_CODES,
  IMPLEMENTING_LABEL,
  KILL_SWITCH_ENABLED_VALUE,
  KILL_SWITCH_ENV,
  LOCK_ACTION,
  implementationBranchName,
} from "./constants.mjs";
import {
  assertBranchIsAvailable,
  evaluateCommitEligibility,
  loadImplementedWriteClaim,
  revalidateCommitIssue,
  validateHandoff,
} from "./handoff.mjs";
import { buildCommitRunnerResult, printCommitRunnerResult } from "./result.mjs";
import { loadVerificationCommands, prepareVerificationEnvironment, runVerificationCommands } from "./verification.mjs";

export class CommitRunnerError extends Error {
  /**
   * @param {string} message
   * @param {number} exitCode
   * @param {string} [reasonCode]
   */
  constructor(message, exitCode, reasonCode) {
    super(message);
    this.name = "CommitRunnerError";
    this.exitCode = exitCode;
    this.reasonCode = reasonCode;
  }
}

const REASON_EXIT_CODES = Object.freeze({
  "write-claim-conflict": EX_CLAIM_CONFLICT,
  "global-execution-lock-conflict": EX_LOCK_CONFLICT,
  "agent-label-configuration-incomplete": EX_LABEL_LIFECYCLE,
  "write-label-configuration-incomplete": EX_LABEL_LIFECYCLE,
  "github-label-update-failed": EX_LABEL_LIFECYCLE,
  "claim-update-failed": EX_CLAIM_TERMINAL,
  "local-commit-disabled": EX_CONFIG,
  "repository-preflight-failed": EX_PREFLIGHT,
});

/**
 * @param {string | null | undefined} reasonCode
 */
export function exitCodeForReason(reasonCode) {
  if (!reasonCode) return EX_OK;
  if (Object.hasOwn(REASON_EXIT_CODES, reasonCode)) return REASON_EXIT_CODES[reasonCode];
  if (FAILED_REASON_CODES.includes(reasonCode)) return EX_FAILED;
  if (BLOCKED_REASON_CODES.includes(reasonCode)) return EX_BLOCKED;
  return EX_INTERNAL;
}

/**
 * @param {{ dryRun: boolean, eligible: boolean, result: string, reasonCode: string | null }} result
 */
export function exitCodeForResult(result) {
  if (result.dryRun) return result.eligible ? EX_OK : exitCodeForReason(result.reasonCode);
  if (result.result === "committed") return EX_OK;
  return exitCodeForReason(result.reasonCode);
}

/**
 * @param {unknown} error
 */
function reasonCodeOf(error) {
  if (error && typeof error === "object" && "reasonCode" in error) {
    const value = /** @type {{ reasonCode?: unknown }} */ (error).reasonCode;
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/**
 * @param {unknown} error
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {string | null} reasonCode
 */
function terminalStateFor(reasonCode) {
  return reasonCode && FAILED_REASON_CODES.includes(reasonCode) ? "failed" : "blocked";
}

/**
 * Resolve the state root for a dry run without creating it.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ repoPath: string, kitRoot: string }} options
 */
function optionalStateRoot(env, options) {
  if (!env.AGENT_KIT_STATE_ROOT) return null;
  try {
    return validateStateRoot(env, {
      sourceRepo: options.repoPath,
      allowedReposText: env.AGENT_KIT_ALLOWED_REPOS,
      kitRoot: options.kitRoot,
    });
  } catch {
    return null;
  }
}

/**
 * M-11c local branch + commit runner.
 *
 * The Issue body is never fetched: everything M-11c needs comes from the write
 * claim, the preserved worktree, and trusted repository config.
 * @param {{
 *   repoKey: string,
 *   issueNumber: number,
 *   dryRun?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   execText?: typeof defaultExecText,
 *   now?: () => Date,
 *   kitRoot?: string,
 *   gitPreflight?: Parameters<typeof evaluateCommitEligibility>[0]["gitPreflight"],
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 *   runVerification?: typeof runVerificationCommands,
 *   loadVerification?: typeof loadVerificationCommands,
 *   prepareVerificationEnvironment?: typeof prepareVerificationEnvironment,
 *   installSignalHandlers?: boolean,
 * }} options
 */
export async function runCommitRunner(options) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const execText = options.execText ?? defaultExecText;
  const dryRun = Boolean(options.dryRun);
  const kitRoot = options.kitRoot ?? kitRepositoryRoot();
  const issueNumber = options.issueNumber;
  const branchName = implementationBranchName(issueNumber);

  let repoPath;
  try {
    repoPath = resolveRepoFromMap(options.repoKey, env);
  } catch (error) {
    throw new CommitRunnerError(messageOf(error), EX_CONFIG);
  }

  let githubRepo;
  try {
    githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText, env }));
  } catch (error) {
    throw new CommitRunnerError(messageOf(error), EX_PREFLIGHT);
  }

  try {
    githubIdentityPreflight({ githubRepo, execText, env });
  } catch (error) {
    throw new CommitRunnerError(messageOf(error), EX_PREFLIGHT);
  }

  let issue;
  try {
    issue = fetchIssue({ githubRepo, issueNumber, execText, env });
  } catch (error) {
    throw new CommitRunnerError(messageOf(error), EX_GITHUB, reasonCodeOf(error) ?? "issue-not-found-before-run");
  }

  if (dryRun) {
    return dryRunResult({
      env,
      now,
      execText,
      repoKey: options.repoKey,
      repoPath,
      githubRepo,
      issueNumber,
      issue,
      branchName,
      stateRoot: optionalStateRoot(env, { repoPath, kitRoot }),
      gitPreflight: options.gitPreflight,
      inspectChanges: options.inspectChanges,
      loadVerification: options.loadVerification ?? loadVerificationCommands,
    });
  }

  if (env[KILL_SWITCH_ENV] !== KILL_SWITCH_ENABLED_VALUE) {
    throw new CommitRunnerError(
      `Local commit is disabled. Set ${KILL_SWITCH_ENV} to enable it.`,
      EX_CONFIG,
      "local-commit-disabled",
    );
  }

  let stateRoot;
  try {
    stateRoot = validateStateRoot(env, {
      sourceRepo: repoPath,
      allowedReposText: env.AGENT_KIT_ALLOWED_REPOS,
      kitRoot,
    });
  } catch (error) {
    throw new CommitRunnerError(messageOf(error), EX_CONFIG);
  }

  const eligibility = evaluateCommitEligibility({
    repoPath,
    githubRepo,
    issueNumber,
    issue,
    stateRoot,
    execText,
    env,
    gitPreflight: options.gitPreflight,
  });
  if (!eligibility.ok) {
    // Nothing has been locked or mutated yet, so the claim keeps the state
    // M-11b left it in and a human decides what to do next.
    return buildCommitRunnerResult({
      timestamp: now().toISOString(),
      repoKey: options.repoKey,
      issueNumber,
      eligible: false,
      result: "blocked",
      reasonCode: eligibility.reasonCode,
      writeClaimState: eligibility.claim ? String(eligibility.claim.state) : null,
    });
  }

  let lock;
  try {
    lock = acquireGlobalLock(
      { action: LOCK_ACTION, githubRepo, issueNumber },
      { env, recoverStale: false, now: now() },
    );
  } catch (error) {
    throw new CommitRunnerError(messageOf(error), EX_LOCK_CONFLICT, "global-execution-lock-conflict");
  }
  if (options.installSignalHandlers) installSignalHandlers(lock);

  try {
    return await runUnderLock({
      env,
      now,
      execText,
      repoKey: options.repoKey,
      repoPath,
      githubRepo,
      issueNumber,
      branchName,
      stateRoot,
      git: eligibility.git,
      inspectChanges: options.inspectChanges,
      runVerification: options.runVerification ?? runVerificationCommands,
      loadVerification: options.loadVerification ?? loadVerificationCommands,
      prepareVerificationEnvironment: options.prepareVerificationEnvironment ?? prepareVerificationEnvironment,
    });
  } finally {
    lock.release();
  }
}

/**
 * @param {{ release: () => boolean }} lock
 */
function installSignalHandlers(lock) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      lock.release();
      process.kill(process.pid, signal);
    });
  }
}

/**
 * Read-only preflight. Runs the full handoff validation and the verification
 * command contract check, but never takes the lock, creates a branch, runs a
 * verification command, commits, or touches the claim or the Issue.
 * @param {{
 *   env: NodeJS.ProcessEnv,
 *   now: () => Date,
 *   execText: typeof defaultExecText,
 *   repoKey: string,
 *   repoPath: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   issue: { number: number, state: string, labels: string[], isPullRequest: boolean },
 *   branchName: string,
 *   stateRoot: string | null,
 *   gitPreflight?: Parameters<typeof evaluateCommitEligibility>[0]["gitPreflight"],
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 *   loadVerification: typeof loadVerificationCommands,
 * }} context
 */
function dryRunResult(context) {
  const base = {
    timestamp: context.now().toISOString(),
    repoKey: context.repoKey,
    issueNumber: context.issueNumber,
    dryRun: true,
    result: "dry-run",
  };

  const eligibility = evaluateCommitEligibility({
    repoPath: context.repoPath,
    githubRepo: context.githubRepo,
    issueNumber: context.issueNumber,
    issue: context.issue,
    stateRoot: context.stateRoot,
    execText: context.execText,
    env: context.env,
    gitPreflight: context.gitPreflight,
  });
  if (!eligibility.ok) {
    return buildCommitRunnerResult({
      ...base,
      eligible: false,
      reasonCode: eligibility.reasonCode,
      writeClaimState: eligibility.claim ? String(eligibility.claim.state) : null,
    });
  }

  try {
    const handoff = validateHandoff({
      repoPath: context.repoPath,
      githubRepo: context.githubRepo,
      issueNumber: context.issueNumber,
      claim: eligibility.claim,
      env: context.env,
      inspectChanges: context.inspectChanges,
    });
    const commands = context.loadVerification(handoff.worktreePath);
    return buildCommitRunnerResult({
      ...base,
      eligible: true,
      reasonCode: DRY_RUN_ELIGIBLE_REASON_CODE,
      writeClaimState: "implemented",
      branchName: context.branchName,
      verificationCommandCount: commands.length,
      changedFileCount: handoff.inspection.changedFileCount,
      addedLines: handoff.inspection.addedLines,
      deletedLines: handoff.inspection.deletedLines,
      changeSetDigest: handoff.changeSetDigest,
    });
  } catch (error) {
    const reasonCode = reasonCodeOf(error);
    if (!reasonCode) throw new CommitRunnerError(messageOf(error), EX_INTERNAL);
    return buildCommitRunnerResult({
      ...base,
      eligible: false,
      reasonCode,
      writeClaimState: "implemented",
    });
  }
}

/**
 * @param {{
 *   env: NodeJS.ProcessEnv,
 *   now: () => Date,
 *   execText: typeof defaultExecText,
 *   repoKey: string,
 *   repoPath: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   branchName: string,
 *   stateRoot: string,
 *   git: { defaultBranch: string },
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 *   runVerification: typeof runVerificationCommands,
 *   loadVerification: typeof loadVerificationCommands,
 *   prepareVerificationEnvironment: typeof prepareVerificationEnvironment,
 * }} context
 */
async function runUnderLock(context) {
  const { env, now, execText, githubRepo, issueNumber, stateRoot } = context;
  const claimKey = { stateRoot, githubRepo, issueNumber };
  /** @type {Record<string, unknown>} */
  const progress = { branchCreated: false, branchName: null, verificationCommandCount: null, verificationPassed: null };

  let claim;
  try {
    claim = loadImplementedWriteClaim(claimKey);
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "preserved-worktree-invalid-state";
    throw new CommitRunnerError(messageOf(error), exitCodeForReason(reasonCode), reasonCode);
  }
  const runId = String(claim.runId);

  /**
   * @param {"committed" | "blocked" | "failed"} toState
   * @param {Record<string, unknown>} patch
   */
  const advanceClaim = (toState, patch) => {
    try {
      return updateWriteClaim({
        ...claimKey,
        expectedRunId: runId,
        expectedState: "implemented",
        toState,
        now: now(),
        patch,
      });
    } catch (error) {
      throw new CommitRunnerError(messageOf(error), EX_CLAIM_TERMINAL, "claim-update-failed");
    }
  };

  /**
   * Safe stop: the claim carries the authoritative reason, the Issue label
   * follows when it still is `agent:implementing`, and the worktree and any
   * branch already created are preserved for a human.
   * @param {"blocked" | "failed"} toState
   * @param {string} reasonCode
   * @param {{ labels?: string[] | null, resultFields?: Record<string, unknown> }} [options]
   */
  const stop = (toState, reasonCode, options = {}) => {
    advanceClaim(toState, { reasonCode });
    let issueStateTransition = "none";
    if (options.labels) {
      try {
        (toState === "blocked" ? transitionToBlocked : transitionToFailed)({
          githubRepo,
          issueNumber,
          currentLabels: options.labels,
          expectedCurrentState: IMPLEMENTING_LABEL,
          execText,
          env,
        });
        issueStateTransition = `implementing-to-${toState}`;
      } catch {
        issueStateTransition = "none";
      }
    }
    return buildCommitRunnerResult({
      timestamp: now().toISOString(),
      repoKey: context.repoKey,
      issueNumber,
      eligible: true,
      result: toState,
      reasonCode,
      lockAcquired: true,
      writeClaimState: toState,
      issueStateTransition,
      ...progress,
      ...(options.resultFields ?? {}),
    });
  };

  let issue;
  try {
    issue = fetchIssue({ githubRepo, issueNumber, execText, env });
  } catch (error) {
    return stop("blocked", reasonCodeOf(error) ?? "issue-not-found-before-run");
  }
  const recheck = revalidateCommitIssue(issue, issueNumber);
  if (!recheck.ok) return stop("blocked", recheck.reasonCode);

  try {
    assertWriteLabelsConfigured({ githubRepo, execText, env });
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "agent-label-configuration-incomplete";
    advanceClaim("blocked", { reasonCode });
    throw new CommitRunnerError(messageOf(error), EX_LABEL_LIFECYCLE, reasonCode);
  }

  const labels = issue.labels;
  let handoff;
  try {
    assertBranchIsAvailable({
      repoPath: context.repoPath,
      githubRepo,
      branchName: context.branchName,
      execText,
      env,
    });
    handoff = validateHandoff({
      repoPath: context.repoPath,
      githubRepo,
      issueNumber,
      claim,
      env,
      inspectChanges: context.inspectChanges,
    });
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "internal-error";
    return stop(terminalStateFor(reasonCode), reasonCode, { labels });
  }

  const changeSummary = {
    changedFileCount: handoff.inspection.changedFileCount,
    addedLines: handoff.inspection.addedLines,
    deletedLines: handoff.inspection.deletedLines,
    changeSetDigest: handoff.changeSetDigest,
  };

  try {
    createImplementationBranch({
      worktreePath: handoff.worktreePath,
      issueNumber,
      baseCommitSha: handoff.baseCommitSha,
      defaultBranch: context.git.defaultBranch,
      expectedDigest: handoff.changeSetDigest,
      env,
      inspectChanges: context.inspectChanges,
    });
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "git-command-failed";
    return stop(terminalStateFor(reasonCode), reasonCode, { labels, resultFields: changeSummary });
  }
  progress.branchCreated = true;
  progress.branchName = context.branchName;

  try {
    const commands = context.loadVerification(handoff.worktreePath);
    progress.verificationCommandCount = commands.length;
    await context.prepareVerificationEnvironment({ worktreePath: handoff.worktreePath, env });
    await context.runVerification({ worktreePath: handoff.worktreePath, commands, env });
    progress.verificationPassed = true;
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "internal-error";
    if (reasonCode === "verification-failed") progress.verificationPassed = false;
    return stop(terminalStateFor(reasonCode), reasonCode, { labels, resultFields: changeSummary });
  }

  let commit;
  try {
    commit = commitChangeSet({
      worktreePath: handoff.worktreePath,
      issueNumber,
      branchName: context.branchName,
      baseCommitSha: handoff.baseCommitSha,
      entries: handoff.inspection.entries,
      expectedDigest: handoff.changeSetDigest,
      env,
      inspectChanges: context.inspectChanges,
    });
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "commit-failed";
    return stop(terminalStateFor(reasonCode), reasonCode, { labels, resultFields: changeSummary });
  }

  advanceClaim("committed", {
    reasonCode: COMMITTED_REASON_CODE,
    branchName: context.branchName,
    commitSha: commit.commitSha,
  });

  // The Issue deliberately stays at agent:implementing: agent:pr-open belongs
  // to M-11d, after the push and the draft PR exist.
  return buildCommitRunnerResult({
    timestamp: now().toISOString(),
    repoKey: context.repoKey,
    issueNumber,
    eligible: true,
    result: "committed",
    reasonCode: COMMITTED_REASON_CODE,
    lockAcquired: true,
    writeClaimState: "committed",
    issueStateTransition: "none",
    branchCreated: true,
    branchName: context.branchName,
    commitCreated: true,
    commitSha: commit.commitSha,
    verificationCommandCount: progress.verificationCommandCount,
    verificationPassed: true,
    ...changeSummary,
  });
}

/**
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   execText?: typeof defaultExecText,
 *   now?: () => Date,
 *   kitRoot?: string,
 *   gitPreflight?: Parameters<typeof evaluateCommitEligibility>[0]["gitPreflight"],
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 *   runVerification?: typeof runVerificationCommands,
 *   loadVerification?: typeof loadVerificationCommands,
 *   prepareVerificationEnvironment?: typeof prepareVerificationEnvironment,
 *   installSignalHandlers?: boolean,
 *   stdout?: (line: string) => void,
 *   stderr?: (line: string) => void,
 * }} [deps]
 */
export async function main(argv, deps = {}) {
  const writeOut = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const writeErr = deps.stderr ?? ((line) => console.error(line));

  let parsed;
  try {
    parsed = parseCommitRunnerArgs(argv);
  } catch (error) {
    writeErr(messageOf(error));
    return EX_USAGE;
  }

  try {
    const result = await runCommitRunner({
      repoKey: parsed.repoKey,
      issueNumber: parsed.issueNumber,
      dryRun: parsed.dryRun,
      env: deps.env ?? process.env,
      execText: deps.execText,
      now: deps.now,
      kitRoot: deps.kitRoot,
      gitPreflight: deps.gitPreflight,
      inspectChanges: deps.inspectChanges,
      runVerification: deps.runVerification,
      loadVerification: deps.loadVerification,
      prepareVerificationEnvironment: deps.prepareVerificationEnvironment,
      installSignalHandlers: deps.installSignalHandlers ?? true,
    });
    printCommitRunnerResult(result, writeOut);
    return exitCodeForResult(result);
  } catch (error) {
    if (error instanceof CommitRunnerError) {
      writeErr(error.message);
      if (error.reasonCode === "local-commit-disabled") {
        // Nothing was locked, claimed, branched, or committed, so the default
        // result fields are accurate and callers still get a machine-readable
        // reason on stdout.
        printCommitRunnerResult(
          buildCommitRunnerResult({
            timestamp: (deps.now ?? (() => new Date()))().toISOString(),
            repoKey: parsed.repoKey,
            issueNumber: parsed.issueNumber,
            result: "disabled",
            reasonCode: error.reasonCode,
          }),
          writeOut,
        );
      }
      return error.exitCode;
    }
    writeErr(messageOf(error));
    return EX_INTERNAL;
  }
}
