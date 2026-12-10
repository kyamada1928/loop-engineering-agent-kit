import { randomUUID } from "node:crypto";
import { acquireGlobalLock } from "../codex-runner/lock.mjs";
import { classifyAttemptLock, LOCK_CLASSIFICATIONS, readGlobalLockState } from "../write-attempt/state.mjs";
import { gitPreflight as defaultGitPreflight, parseGitHubRepo, resolveAllowedRepository } from "../codex-runner/preflight.mjs";
import {
  defaultExecText,
  githubIdentityPreflight,
  readOriginUrl,
  resolveGhBinary,
} from "../issue-scanner/github.mjs";
import { fetchIssue } from "../issue-scanner/labels.mjs";
import { normalizeIssueItem } from "../issue-scanner/select.mjs";
import { kitRepositoryRoot, validateStateRoot } from "../issue-scanner/state-root.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { parseWriteRunnerArgs } from "./cli.mjs";
import { createWriteClaim, readWriteClaim, updateWriteClaim } from "./claim.mjs";
import { runWorkspaceWriteCodex } from "./codex.mjs";
import {
  BLOCKED_REASON_CODES,
  DIFF_BUDGET,
  IMPLEMENTING_LABEL,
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
  KILL_SWITCH_ENABLED_VALUE,
  KILL_SWITCH_ENV,
  LOCK_ACTION,
  implementationBranchName,
} from "./constants.mjs";
import { computeChangeSetDigest } from "./digest.mjs";
import { inspectWorkspaceChanges } from "./diff.mjs";
import { evaluateWriteEligibility, refExists, remoteBranchExists, revalidateWriteIssue } from "./eligibility.mjs";
import {
  assertWriteLabelsConfigured,
  transitionToBlocked,
  transitionToFailed,
  transitionToImplementing,
} from "./labels.mjs";
import { buildWorkspaceWritePrompt, normalizeIssueBody } from "./prompt.mjs";
import { loadProjectProtectedPaths } from "./protected-paths.mjs";
import { buildWriteRunnerResult, printWriteRunnerResult } from "./result.mjs";
import { assertNoUnsafeSymlinks } from "./symlink.mjs";
import {
  createWorktree,
  ensureWriteWorktreeParent,
  plannedWriteWorktreePath,
  removeWorktree,
  validateWorktree,
  validateWorktreeRoot,
} from "./worktree.mjs";

export class WriteRunnerError extends Error {
  /**
   * @param {string} message
   * @param {number} exitCode
   * @param {string} [reasonCode]
   */
  constructor(message, exitCode, reasonCode) {
    super(message);
    this.name = "WriteRunnerError";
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
  "workspace-write-disabled": EX_CONFIG,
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
  if (result.result === "implemented") return EX_OK;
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

function shouldRecoverResumeLock({ env, resumeRunId, githubRepo, issueNumber }) {
  if (typeof resumeRunId !== "string" || resumeRunId.length === 0) return false;
  return classifyAttemptLock({ lock: readGlobalLockState(env), githubRepo, issueNumber }) === LOCK_CLASSIFICATIONS.STALE_SAME_ATTEMPT;
}

function defaultRunId() {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

/**
 * Fetch the Issue once including its body. The body is used only to build the
 * Codex prompt; it is never logged, printed, or stored on a claim.
 * @param {{
 *   githubRepo: string,
 *   issueNumber: number,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function fetchIssueWithBody(options) {
  const execText = options.execText ?? defaultExecText;
  const gh = resolveGhBinary(options.env);
  let raw;
  try {
    raw = execText(gh, ["api", `repos/${options.githubRepo}/issues/${options.issueNumber}`]);
  } catch (error) {
    const message = messageOf(error);
    if (/\b404\b/.test(message) || /Not Found/i.test(message)) {
      const notFound = new Error("Issue was not found");
      notFound.reasonCode = "issue-not-found-before-run";
      throw notFound;
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub issue response is invalid JSON");
  }
  return {
    issue: normalizeIssueItem(parsed),
    body: normalizeIssueBody(/** @type {{ body?: unknown }} */ (parsed).body),
  };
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
 * @param {{
 *   repoKey: string,
 *   issueNumber: number,
 *   dryRun?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   execText?: typeof defaultExecText,
 *   now?: () => Date,
 *   runId?: string,
 *   resumeRunId?: string,
 *   kitRoot?: string,
 *   gitPreflight?: Parameters<typeof evaluateWriteEligibility>[0]["gitPreflight"],
 *   runCodex?: typeof runWorkspaceWriteCodex,
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 *   installSignalHandlers?: boolean,
 * }} options
 */
export async function runWriteRunner(options) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const execText = options.execText ?? defaultExecText;
  const runId = options.runId ?? defaultRunId();
  const resumeRunId = options.resumeRunId;
  const dryRun = Boolean(options.dryRun);
  const kitRoot = options.kitRoot ?? kitRepositoryRoot();
  const runCodex = options.runCodex ?? runWorkspaceWriteCodex;
  const inspectChanges = options.inspectChanges ?? inspectWorkspaceChanges;
  const issueNumber = options.issueNumber;

  let repoPath;
  try {
    repoPath = resolveRepoFromMap(options.repoKey, env);
  } catch (error) {
    throw new WriteRunnerError(messageOf(error), EX_CONFIG);
  }

  let githubRepo;
  try {
    githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText, env }));
  } catch (error) {
    throw new WriteRunnerError(messageOf(error), EX_PREFLIGHT);
  }

  try {
    githubIdentityPreflight({ githubRepo, execText, env });
  } catch (error) {
    throw new WriteRunnerError(messageOf(error), EX_PREFLIGHT);
  }

  let fetched;
  try {
    fetched = fetchIssueWithBody({ githubRepo, issueNumber, execText, env });
  } catch (error) {
    throw new WriteRunnerError(messageOf(error), EX_GITHUB, reasonCodeOf(error) ?? "issue-not-found-before-run");
  }

  if (dryRun) {
    const eligibility = evaluateWriteEligibility({
      repoPath,
      githubRepo,
      issueNumber,
      issue: fetched.issue,
      stateRoot: optionalStateRoot(env, { repoPath, kitRoot }),
      execText,
      env,
      gitPreflight: options.gitPreflight,
    });
    return buildWriteRunnerResult({
      timestamp: now().toISOString(),
      repoKey: options.repoKey,
      issueNumber,
      dryRun: true,
      eligible: eligibility.ok,
      result: "dry-run",
      reasonCode: eligibility.reasonCode,
    });
  }

  if (env[KILL_SWITCH_ENV] !== KILL_SWITCH_ENABLED_VALUE) {
    throw new WriteRunnerError(
      `Workspace-write is disabled. Set ${KILL_SWITCH_ENV} to enable it.`,
      EX_CONFIG,
      "workspace-write-disabled",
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
    throw new WriteRunnerError(messageOf(error), EX_CONFIG);
  }

  const eligibility = resumeRunId
    ? evaluateResumeEligibility({
        repoPath,
        githubRepo,
        issueNumber,
        issue: fetched.issue,
        stateRoot,
        execText,
        env,
        gitPreflight: options.gitPreflight ?? defaultGitPreflight,
        expectedRunId: resumeRunId,
      })
    : evaluateWriteEligibility({
        repoPath,
        githubRepo,
        issueNumber,
        issue: fetched.issue,
        stateRoot,
        execText,
        env,
        gitPreflight: options.gitPreflight,
      });
  if (!eligibility.ok) {
    return buildWriteRunnerResult({
      timestamp: now().toISOString(),
      repoKey: options.repoKey,
      issueNumber,
      eligible: false,
      result: "blocked",
      reasonCode: eligibility.reasonCode,
    });
  }

  let lock;
  try {
    lock = acquireGlobalLock(
      { action: LOCK_ACTION, githubRepo, issueNumber },
      { env, recoverStale: shouldRecoverResumeLock({ env, resumeRunId, githubRepo, issueNumber }), now: now() },
    );
  } catch (error) {
    throw new WriteRunnerError(messageOf(error), EX_LOCK_CONFLICT, "global-execution-lock-conflict");
  }
  if (options.installSignalHandlers) installSignalHandlers(lock);

  try {
    return await runUnderLock({
      env,
      now,
      execText,
      runId,
      resumeRunId,
      repoKey: options.repoKey,
      repoPath,
      githubRepo,
      issueNumber,
      stateRoot,
      git: eligibility.git,
      issueBody: fetched.body,
      runCodex,
      inspectChanges,
      staleLockRecovered: lock.staleLockRecovered === true,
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

function hasExactlyAgentLabel(issue, expected) {
  const labels = (issue?.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)).filter((name) => /^agent:/.test(name));
  return labels.length === 1 && labels[0] === expected;
}

function worktreeClean(worktreePath, execText, env) {
  return execText("git", ["status", "--porcelain"], { cwd: worktreePath, env }) === "";
}

function evaluateResumeEligibility(options) {
  if (options.issue?.number !== options.issueNumber) return { ok: false, reasonCode: "issue-identity-mismatch", git: null };
  if (options.issue?.state !== "OPEN") return { ok: false, reasonCode: "issue-state-changed-during-run", git: null };
  if (!hasExactlyAgentLabel(options.issue, IMPLEMENTING_LABEL)) return { ok: false, reasonCode: "issue-not-implementing", git: null };

  let claim;
  try {
    claim = readWriteClaim({ stateRoot: options.stateRoot, githubRepo: options.githubRepo, issueNumber: options.issueNumber });
  } catch {
    return { ok: false, reasonCode: "write-claim-unreadable", git: null };
  }
  if (claim.runId !== options.expectedRunId) return { ok: false, reasonCode: "write-claim-run-id-mismatch", git: null };
  if (claim.state !== "implementing") return { ok: false, reasonCode: "write-claim-not-resumable", git: null };
  if (claim.commitSha !== undefined || claim.pullRequestNumber !== undefined) {
    return { ok: false, reasonCode: "write-claim-not-preimplementation", git: null };
  }

  try {
    resolveAllowedRepository(options.repoPath, options.env);
  } catch {
    return { ok: false, reasonCode: "repository-not-allowlisted", git: null };
  }

  let git;
  try {
    git = options.gitPreflight(options.repoPath);
  } catch {
    return { ok: false, reasonCode: "repository-preflight-failed", git: null };
  }

  const branchName = implementationBranchName(options.issueNumber);
  try {
    if (
      refExists({ repoPath: options.repoPath, ref: `refs/heads/${branchName}`, execText: options.execText, env: options.env }) ||
      refExists({ repoPath: options.repoPath, ref: `refs/remotes/origin/${branchName}`, execText: options.execText, env: options.env }) ||
      remoteBranchExists({ githubRepo: options.githubRepo, branchName, execText: options.execText, env: options.env })
    ) {
      return { ok: false, reasonCode: "branch-already-exists", git: null };
    }
  } catch {
    return { ok: false, reasonCode: "repository-preflight-failed", git: null };
  }

  return { ok: true, reasonCode: null, details: { agentState: IMPLEMENTING_LABEL }, git };
}

/**
 * @param {{
 *   env: NodeJS.ProcessEnv,
 *   now: () => Date,
 *   execText: typeof defaultExecText,
 *   runId: string,
 *   resumeRunId?: string,
 *   repoKey: string,
 *   repoPath: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   stateRoot: string,
 *   git: { defaultBranch: string, sourceCommit?: string },
 *   issueBody: string,
 *   runCodex: typeof runWorkspaceWriteCodex,
 *   inspectChanges: typeof inspectWorkspaceChanges,
 *   staleLockRecovered?: boolean,
 * }} context
 */
async function runUnderLock(context) {
  const { env, now, execText, runId, resumeRunId, githubRepo, issueNumber, stateRoot } = context;
  const claimKey = { stateRoot, githubRepo, issueNumber };
  const isResume = typeof resumeRunId === "string" && resumeRunId.length > 0;
  const effectiveRunId = isResume ? resumeRunId : runId;

  if (!isResume) {
    try {
      createWriteClaim({
        ...claimKey,
        runId: effectiveRunId,
        now: now(),
        issueBody: context.issueBody,
        baseCommitSha: context.git.sourceCommit,
        executionStage: "claim-created",
      });
    } catch (error) {
      const reasonCode = reasonCodeOf(error);
      if (reasonCode === "write-claim-conflict") {
        throw new WriteRunnerError(messageOf(error), EX_CLAIM_CONFLICT, reasonCode);
      }
      throw new WriteRunnerError(messageOf(error), EX_INTERNAL);
    }
  }

  /**
   * @param {string} toState
   * @param {Record<string, unknown>} patch
   */
  const advanceClaim = (toState, patch) => {
    try {
      return updateWriteClaim({ ...claimKey, expectedRunId: effectiveRunId, toState, now: now(), patch });
    } catch (error) {
      throw new WriteRunnerError(messageOf(error), EX_CLAIM_TERMINAL, "claim-update-failed");
    }
  };

  /**
   * @param {"blocked" | "failed"} toState
   * @param {string} reasonCode
   * @param {Record<string, unknown>} [patch]
   * @param {Record<string, unknown>} [resultFields]
   */
  const stop = (toState, reasonCode, patch = {}, resultFields = {}) => {
    advanceClaim(toState, { reasonCode, ...patch });
    return buildWriteRunnerResult({
      timestamp: now().toISOString(),
      repoKey: context.repoKey,
      issueNumber,
      eligible: true,
      result: toState,
      reasonCode,
      lockAcquired: true,
      writeClaimCreated: true,
      writeClaimState: toState,
      ...resultFields,
    });
  };

  let issue;
  try {
    issue = fetchIssue({ githubRepo, issueNumber, execText, env });
  } catch (error) {
    return stop("blocked", reasonCodeOf(error) ?? "issue-not-found-before-run");
  }

  const recheck = isResume
    ? hasExactlyAgentLabel(issue, IMPLEMENTING_LABEL) && issue.state === "OPEN"
      ? { ok: true, reasonCode: null }
      : { ok: false, reasonCode: "issue-not-implementing" }
    : revalidateWriteIssue(issue, issueNumber);
  if (!recheck.ok) return stop("blocked", recheck.reasonCode);

  try {
    assertWriteLabelsConfigured({ githubRepo, execText, env });
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "agent-label-configuration-incomplete";
    advanceClaim("blocked", { reasonCode });
    throw new WriteRunnerError(messageOf(error), EX_LABEL_LIFECYCLE, reasonCode);
  }

  let implementingLabels = issue.labels;
  if (!isResume) {
    try {
      implementingLabels = transitionToImplementing({
        githubRepo,
        issueNumber,
        currentLabels: issue.labels,
        execText,
        env,
      });
    } catch (error) {
      advanceClaim("failed", { reasonCode: "github-label-update-failed" });
      throw new WriteRunnerError(messageOf(error), EX_LABEL_LIFECYCLE, "github-label-update-failed");
    }
  }

  advanceClaim("implementing", { executionStage: isResume ? "codex-starting" : "issue-transitioned" });
  const transition = isResume ? "resume-implementing" : "write-approved-to-implementing";

  /**
   * Apply the safe stop label (`agent:implementing → agent:blocked | agent:failed`).
   * A failure here is never rolled back: the claim already holds the authoritative
   * terminal state, and the unsuffixed transition marks the divergence for a human.
   * @param {"blocked" | "failed"} toState
   */
  const applyTerminalLabel = (toState) => {
    try {
      (toState === "blocked" ? transitionToBlocked : transitionToFailed)({
        githubRepo,
        issueNumber,
        currentLabels: implementingLabels,
        expectedCurrentState: IMPLEMENTING_LABEL,
        execText,
        env,
      });
      return `${transition}-to-${toState}`;
    } catch {
      return transition;
    }
  };

  /**
   * @param {"blocked" | "failed"} toState
   * @param {string} reasonCode
   * @param {Record<string, unknown>} [patch]
   * @param {Record<string, unknown>} [resultFields]
   */
  const stopAfterTransition = (toState, reasonCode, patch = {}, resultFields = {}) => {
    const result = stop(toState, reasonCode, patch, { issueStateTransition: transition, ...resultFields });
    result.issueStateTransition = applyTerminalLabel(toState);
    return result;
  };

  let worktreeRoot;
  let worktreePath;
  let baseCommitSha;
  try {
    worktreeRoot = validateWorktreeRoot(env, context.repoPath, env.AGENT_KIT_ALLOWED_REPOS ?? "");
    worktreePath = plannedWriteWorktreePath(worktreeRoot, githubRepo, issueNumber, effectiveRunId);
    if (!isResume) {
      ensureWriteWorktreeParent(worktreePath, worktreeRoot);
      createWorktree(context.repoPath, worktreePath, context.git.defaultBranch);
    }
    baseCommitSha = validateWorktree(
      context.repoPath,
      worktreePath,
      context.git.defaultBranch,
      context.git.sourceCommit,
    );
    assertNoUnsafeSymlinks(worktreePath);
    if (isResume && !worktreeClean(worktreePath, execText, env)) {
      throw Object.assign(new Error("Interrupted write worktree is not clean"), { reasonCode: "interrupted-worktree-dirty" });
    }
    advanceClaim("implementing", { executionStage: "worktree-created", baseCommitSha });
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "worktree-setup-failed";
    const cleanup = worktreePath
      ? safeCleanup({ repoPath: context.repoPath, worktreePath, runId: effectiveRunId, root: worktreeRoot })
      : { preservedForInspection: false };
    return stopAfterTransition(
      reasonCode === "symlink-escape-detected" ? "blocked" : "failed",
      reasonCode,
      baseCommitSha ? { baseCommitSha } : {},
      { worktreePreserved: cleanup.preservedForInspection },
    );
  }

  advanceClaim("implementing", { executionStage: "codex-running", baseCommitSha });
  const codexResult = await context.runCodex({
    cwd: worktreePath,
    prompt: buildWorkspaceWritePrompt({ githubRepo, issueNumber, issueBody: context.issueBody }),
    env,
    timeoutMs: undefined,
  });

  if (codexResult.terminationKind !== "exit-zero" || codexResult.exitCode !== 0) {
    const reasonCode =
      codexResult.terminationKind === "spawn-failed"
        ? "codex-spawn-failed"
        : codexResult.terminationKind === "timeout"
          ? "codex-timeout"
          : codexResult.terminationKind === "output-overflow"
            ? "codex-output-too-large"
          : codexResult.terminationKind === "signal"
            ? "codex-terminated-by-signal"
            : codexResult.terminationKind === "invalid-output"
              ? "codex-output-invalid"
              : "codex-exited-nonzero";
    const cleanup = safeCleanup({ repoPath: context.repoPath, worktreePath, runId: effectiveRunId, root: worktreeRoot });
    return stopAfterTransition(
      "failed",
      reasonCode,
      {
        baseCommitSha,
        ...(typeof codexResult.exitCode === "number" ? { codexExitCode: codexResult.exitCode } : {}),
        ...(typeof codexResult.terminationKind === "string"
          ? { codexTerminationKind: codexResult.terminationKind }
          : {}),
        ...(typeof codexResult.elapsedMs === "number" ? { codexElapsedMs: codexResult.elapsedMs } : {}),
        ...(typeof codexResult.outputTruncated === "boolean"
          ? { codexOutputTruncated: codexResult.outputTruncated }
          : {}),
        ...(typeof codexResult.retainedOutputBytes === "number"
          ? { codexRetainedOutputBytes: codexResult.retainedOutputBytes }
          : {}),
      },
      {
        codexExitCode: codexResult.exitCode ?? null,
        codexTerminationKind:
          typeof codexResult.terminationKind === "string" ? codexResult.terminationKind : "invalid-output",
        codexElapsedMs: typeof codexResult.elapsedMs === "number" ? codexResult.elapsedMs : null,
        codexOutputTruncated: codexResult.outputTruncated === true,
        codexRetainedOutputBytes:
          typeof codexResult.retainedOutputBytes === "number" ? codexResult.retainedOutputBytes : null,
        worktreePreserved: cleanup.preservedForInspection,
      },
    );
  }

  let inspection;
  try {
    assertNoUnsafeSymlinks(worktreePath);
    inspection = context.inspectChanges({
      worktreePath,
      projectProtectedPaths: loadProjectProtectedPaths(worktreePath),
      budget: DIFF_BUDGET,
      env,
    });
  } catch (error) {
    const reasonCode = reasonCodeOf(error) ?? "internal-error";
    const cleanup = safeCleanup({ repoPath: context.repoPath, worktreePath, runId: effectiveRunId, root: worktreeRoot });
    return stopAfterTransition(
      FAILED_REASON_CODES.includes(reasonCode) ? "failed" : "blocked",
      reasonCode,
      { baseCommitSha, codexExitCode: codexResult.exitCode },
      {
        codexExitCode: codexResult.exitCode,
        codexTerminationKind: codexResult.terminationKind,
        codexElapsedMs: codexResult.elapsedMs,
        codexOutputTruncated: codexResult.outputTruncated,
        codexRetainedOutputBytes: codexResult.retainedOutputBytes,
        worktreePreserved: cleanup.preservedForInspection,
      },
    );
  }

  if (inspection.changedFileCount === 0) {
    const cleanup = safeCleanup({ repoPath: context.repoPath, worktreePath, runId: effectiveRunId, root: worktreeRoot });
    return stopAfterTransition(
      "blocked",
      "no-changes-produced",
      { baseCommitSha, codexExitCode: codexResult.exitCode, changedFileCount: 0, addedLines: 0, deletedLines: 0 },
      {
        codexExitCode: codexResult.exitCode,
        codexTerminationKind: codexResult.terminationKind,
        codexElapsedMs: codexResult.elapsedMs,
        codexOutputTruncated: codexResult.outputTruncated,
        codexRetainedOutputBytes: codexResult.retainedOutputBytes,
        changedFileCount: 0,
        addedLines: 0,
        deletedLines: 0,
        worktreePreserved: cleanup.preservedForInspection,
      },
    );
  }

  const changeSetDigest = computeChangeSetDigest(inspection.entries);
  advanceClaim("implemented", {
    reasonCode: "implemented-pending-commit",
    baseCommitSha,
    codexExitCode: codexResult.exitCode,
    codexTerminationKind: codexResult.terminationKind,
    codexElapsedMs: codexResult.elapsedMs,
    codexOutputTruncated: codexResult.outputTruncated,
    codexRetainedOutputBytes: codexResult.retainedOutputBytes,
    changeSetDigest,
    changedFileCount: inspection.changedFileCount,
    addedLines: inspection.addedLines,
    deletedLines: inspection.deletedLines,
    executionStage: "implementation-completed",
  });

  return buildWriteRunnerResult({
    timestamp: now().toISOString(),
    repoKey: context.repoKey,
    issueNumber,
    eligible: true,
    result: "implemented",
    reasonCode: "implemented-pending-commit",
    lockAcquired: true,
    writeClaimCreated: true,
    writeClaimState: "implemented",
    issueStateTransition: transition,
    codexExitCode: codexResult.exitCode,
    codexTerminationKind: codexResult.terminationKind,
    codexElapsedMs: codexResult.elapsedMs,
    codexOutputTruncated: codexResult.outputTruncated,
    codexRetainedOutputBytes: codexResult.retainedOutputBytes,
    changedFileCount: inspection.changedFileCount,
    addedLines: inspection.addedLines,
    deletedLines: inspection.deletedLines,
    changeSetDigest,
    worktreePreserved: true,
    staleLockRecovered: context.staleLockRecovered === true,
  });
}

/**
 * Remove the worktree only when it is clean and owned by this run; a dirty
 * worktree is always preserved for human inspection.
 * @param {{ repoPath: string, worktreePath: string, runId: string, root: string }} options
 */
function safeCleanup(options) {
  try {
    return removeWorktree(options.repoPath, options.worktreePath, { runId: options.runId, worktreePath: options.worktreePath }, options.root);
  } catch {
    return { cleanupResult: "preserved-remove-failed", preservedForInspection: true };
  }
}

/**
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   execText?: typeof defaultExecText,
 *   now?: () => Date,
 *   runId?: string,
 *   kitRoot?: string,
 *   runCodex?: typeof runWorkspaceWriteCodex,
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 *   gitPreflight?: Parameters<typeof evaluateWriteEligibility>[0]["gitPreflight"],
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
    parsed = parseWriteRunnerArgs(argv);
  } catch (error) {
    writeErr(messageOf(error));
    return EX_USAGE;
  }

  try {
    const result = await runWriteRunner({
      repoKey: parsed.repoKey,
      issueNumber: parsed.issueNumber,
      dryRun: parsed.dryRun,
      env: deps.env ?? process.env,
      execText: deps.execText,
      now: deps.now,
      runId: deps.runId,
      kitRoot: deps.kitRoot,
      runCodex: deps.runCodex,
      inspectChanges: deps.inspectChanges,
      gitPreflight: deps.gitPreflight,
      installSignalHandlers: deps.installSignalHandlers ?? true,
    });
    printWriteRunnerResult(result, writeOut);
    return exitCodeForResult(result);
  } catch (error) {
    if (error instanceof WriteRunnerError) {
      writeErr(error.message);
      if (error.reasonCode === "workspace-write-disabled") {
        // Nothing was locked, claimed, or mutated yet, so the default result
        // fields are accurate and callers still get a machine-readable reason.
        printWriteRunnerResult(
          buildWriteRunnerResult({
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
