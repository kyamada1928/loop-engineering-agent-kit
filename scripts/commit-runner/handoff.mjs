import fs from "node:fs";
import path from "node:path";
import { hasExactlyAgentState, validateAgentStateLabels } from "../agent-state-validator.mjs";
import { gitPreflight as defaultGitPreflight, resolveAllowedRepository } from "../codex-runner/preflight.mjs";
import { isInside } from "../codex-runner/worktree.mjs";
import { claimPath, readClaimMetadata } from "../issue-scanner/claim.mjs";
import { defaultExecText, resolveGhBinary } from "../issue-scanner/github.mjs";
import { readWriteClaim, splitGitHubRepo } from "../write-runner/claim.mjs";
import { computeChangeSetDigest } from "../write-runner/digest.mjs";
import { inspectWorkspaceChanges } from "../write-runner/diff.mjs";
import {
  classifyGitPreflightError,
  openPullRequestExists,
  refExists,
  remoteBranchExists,
} from "../write-runner/eligibility.mjs";
import { loadProjectProtectedPaths } from "../write-runner/protected-paths.mjs";
import { assertNoUnsafeSymlinks } from "../write-runner/symlink.mjs";
import { plannedWriteWorktreePath, validateWorktreeRoot } from "../write-runner/worktree.mjs";
import { DIFF_BUDGET, IMPLEMENTING_LABEL, implementationBranchName } from "./constants.mjs";
import { commitRunnerError, gitRaw, gitText, splitNul } from "./git.mjs";

const PERMISSION_RANK = { NONE: 0, READ: 1, TRIAGE: 2, WRITE: 3, MAINTAIN: 4, ADMIN: 5 };

/**
 * @param {string} reasonCode
 * @param {Record<string, unknown>} [details]
 */
function blocked(reasonCode, details = {}) {
  return { ok: false, reasonCode, details };
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

/**
 * Re-check Issue identity and label state. M-11c starts from `agent:implementing`,
 * the state M-11b left behind, and never accepts any other agent state.
 * @param {{ number: number, state: string, labels: string[], isPullRequest: boolean }} issue
 * @param {number} expectedIssueNumber
 */
export function revalidateCommitIssue(issue, expectedIssueNumber) {
  if (issue.number !== expectedIssueNumber) return blocked("issue-identity-mismatch");
  if (issue.isPullRequest) return blocked("issue-became-pull-request");
  if (issue.state === "CLOSED") return blocked("issue-closed-before-run");
  if (issue.state !== "OPEN") return blocked("issue-state-changed-during-run");
  if (!validateAgentStateLabels(issue.labels).ok) return blocked("invalid-agent-label-state");
  if (!hasExactlyAgentState(issue.labels, IMPLEMENTING_LABEL)) return blocked("issue-state-changed-during-run");
  return { ok: true, reasonCode: null, details: {} };
}

/**
 * @param {{ githubRepo: string, execText: typeof defaultExecText, env?: NodeJS.ProcessEnv }} options
 */
function readViewerPermission(options) {
  const gh = resolveGhBinary(options.env);
  const raw = options.execText(gh, ["api", `repos/${options.githubRepo}`, "--jq", ".permissions"]);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub repository permissions response is invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "NONE";
  const permissions = /** @type {Record<string, unknown>} */ (parsed);
  if (permissions.admin === true) return "ADMIN";
  if (permissions.maintain === true) return "MAINTAIN";
  if (permissions.push === true) return "WRITE";
  if (permissions.triage === true) return "TRIAGE";
  if (permissions.pull === true) return "READ";
  return "NONE";
}

/**
 * Read the M-11b write claim that M-11c is expected to continue.
 * A missing claim, an unreadable claim, and a claim in any state other than
 * `implemented` are all the same thing from here: there is no committable
 * handoff, so the run stops without touching anything.
 * @param {{ stateRoot: string, githubRepo: string, issueNumber: number }} options
 */
export function loadImplementedWriteClaim(options) {
  let claim;
  try {
    claim = readWriteClaim(options);
  } catch {
    throw commitRunnerError("Write claim is missing or unreadable", "preserved-worktree-invalid-state");
  }
  if (claim.state !== "implemented") {
    throw commitRunnerError("Write claim is not in state implemented", "preserved-worktree-invalid-state");
  }
  return claim;
}

/**
 * Confirm the fixed branch is absent locally and remotely and that no open PR
 * already uses it. Repeated from M-11b start because the world may have moved.
 * @param {{
 *   repoPath: string,
 *   githubRepo: string,
 *   branchName: string,
 *   execText: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function assertBranchIsAvailable(options) {
  const { repoPath, githubRepo, branchName, execText, env } = options;
  if (
    refExists({ repoPath, ref: `refs/heads/${branchName}`, execText, env }) ||
    refExists({ repoPath, ref: `refs/remotes/origin/${branchName}`, execText, env }) ||
    remoteBranchExists({ githubRepo, branchName, execText, env })
  ) {
    throw commitRunnerError("Implementation branch already exists", "branch-already-exists");
  }
  if (openPullRequestExists({ githubRepo, branchName, execText, env })) {
    throw commitRunnerError("An open pull request already uses the implementation branch", "open-pr-already-exists");
  }
  return true;
}

/**
 * Evaluate every read-only M-11c eligibility requirement.
 * Returns safe details only: no absolute paths, Issue body, tokens, or env values.
 * @param {{
 *   repoPath: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   issue: { number: number, state: string, labels: string[], isPullRequest: boolean },
 *   stateRoot?: string | null,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 *   gitPreflight?: typeof defaultGitPreflight,
 * }} options
 */
export function evaluateCommitEligibility(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const gitPreflight = options.gitPreflight ?? defaultGitPreflight;
  const branchName = implementationBranchName(options.issueNumber);

  const identity = revalidateCommitIssue(options.issue, options.issueNumber);
  if (!identity.ok) return { ...identity, git: null, claim: null };

  if (!options.stateRoot) {
    return { ...blocked("state-root-unavailable"), git: null, claim: null };
  }

  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const readOnlyClaimDir = claimPath(options.stateRoot, owner, name, options.issueNumber);
  let readOnlyClaim;
  try {
    readOnlyClaim = readClaimMetadata(readOnlyClaimDir);
  } catch {
    return { ...blocked("read-only-analysis-missing"), git: null, claim: null };
  }
  if (readOnlyClaim.state !== "analyzed") {
    return {
      ...blocked("read-only-analysis-missing", { readOnlyClaimState: readOnlyClaim.state }),
      git: null,
      claim: null,
    };
  }

  let claim;
  try {
    claim = loadImplementedWriteClaim({
      stateRoot: options.stateRoot,
      githubRepo: options.githubRepo,
      issueNumber: options.issueNumber,
    });
  } catch (error) {
    return { ...blocked(reasonCodeOf(error) ?? "preserved-worktree-invalid-state"), git: null, claim: null };
  }
  if (claim.repositoryOwner !== owner || claim.repositoryName !== name) {
    return { ...blocked("preserved-worktree-ownership-mismatch"), git: null, claim: null };
  }

  try {
    resolveAllowedRepository(options.repoPath, env);
  } catch {
    return { ...blocked("repository-not-allowlisted"), git: null, claim: null };
  }

  let git;
  try {
    git = gitPreflight(options.repoPath);
  } catch (error) {
    return { ...blocked(classifyGitPreflightError(error)), git: null, claim: null };
  }
  if (branchName === git.defaultBranch) {
    return { ...blocked("default-branch-mismatch"), git: null, claim: null };
  }

  const viewerPermission = readViewerPermission({ githubRepo: options.githubRepo, execText, env });
  if ((PERMISSION_RANK[viewerPermission] ?? 0) < PERMISSION_RANK.WRITE) {
    return { ...blocked("insufficient-repository-permission", { viewerPermission }), git: null, claim: null };
  }

  try {
    assertBranchIsAvailable({
      repoPath: options.repoPath,
      githubRepo: options.githubRepo,
      branchName,
      execText,
      env,
    });
  } catch (error) {
    const reasonCode = reasonCodeOf(error);
    if (!reasonCode) throw error;
    return { ...blocked(reasonCode), git: null, claim: null };
  }

  return {
    ok: true,
    reasonCode: null,
    details: { agentState: IMPLEMENTING_LABEL, viewerPermission, defaultBranch: git.defaultBranch },
    git,
    claim,
  };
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
 * Reject a symlinked component anywhere between the worktree root and the
 * preserved worktree itself, so a replaced parent directory cannot redirect the
 * commit into a different tree.
 * @param {string} worktreePath
 * @param {string} worktreeRoot
 */
export function assertNoSymlinkedAncestor(worktreePath, worktreeRoot) {
  if (!isInside(worktreePath, worktreeRoot)) {
    throw commitRunnerError("Preserved worktree escaped the worktree root", "symlink-escape-detected");
  }
  const segments = path.relative(worktreeRoot, worktreePath).split(path.sep).filter(Boolean);
  let current = worktreeRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error && /** @type {{ code?: string }} */ (error).code === "ENOENT") {
        throw commitRunnerError("Preserved worktree does not exist", "preserved-worktree-missing");
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw commitRunnerError("Preserved worktree path contains a symlink", "symlink-escape-detected");
    }
    if (!stat.isDirectory()) {
      throw commitRunnerError("Preserved worktree path is not a directory", "preserved-worktree-invalid-state");
    }
  }
  if (!isInside(realpath(worktreePath), realpath(worktreeRoot))) {
    throw commitRunnerError("Preserved worktree resolves outside the worktree root", "symlink-escape-detected");
  }
  return worktreePath;
}

/**
 * Confirm the preserved worktree is a linked worktree of the source repository
 * this run resolved, and not some unrelated checkout that happens to sit at the
 * derived path.
 * @param {{ repoPath: string, worktreePath: string, env?: NodeJS.ProcessEnv }} options
 */
export function assertRegisteredWorktree(options) {
  const listing = gitRaw(["worktree", "list", "--porcelain", "-z"], {
    cwd: options.repoPath,
    env: options.env,
  });
  const registered = splitNul(listing)
    .filter((record) => record.startsWith("worktree "))
    .map((record) => record.slice("worktree ".length));
  const target = realpath(options.worktreePath);
  const match = registered.some((entry) => {
    try {
      return realpath(entry) === target;
    } catch {
      return false;
    }
  });
  if (!match) {
    throw commitRunnerError(
      "Preserved worktree is not registered against the source repository",
      "preserved-worktree-ownership-mismatch",
    );
  }
  return true;
}

/**
 * Confirm the Git author and committer identity resolve without prompting.
 * The runner never writes Git config: a missing identity is a human decision.
 * @param {{ worktreePath: string, env?: NodeJS.ProcessEnv }} options
 */
export function assertGitIdentity(options) {
  for (const variable of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    let ident;
    try {
      ident = gitText(["var", variable], { cwd: options.worktreePath, env: options.env });
    } catch {
      throw commitRunnerError("Git identity is not configured", "git-identity-missing");
    }
    if (!/^.+ <[^<>@\s]+@[^<>@\s]+> \d+ [+-]\d{4}$/.test(ident)) {
      throw commitRunnerError("Git identity is not configured", "git-identity-missing");
    }
  }
  for (const key of ["user.name", "user.email"]) {
    let value;
    try {
      value = gitText(["config", "--get", key], { cwd: options.worktreePath, env: options.env });
    } catch {
      throw commitRunnerError("Git identity is not configured", "git-identity-missing");
    }
    if (value.length === 0) throw commitRunnerError("Git identity is not configured", "git-identity-missing");
  }
  return true;
}

/**
 * Full M-11c handoff validation on the preserved M-11b worktree.
 *
 * Every failure carries a `reasonCode` and leaves the worktree untouched: the
 * policy is preserve, never repair, never retry.
 * @param {{
 *   repoPath: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   claim: Record<string, unknown>,
 *   env?: NodeJS.ProcessEnv,
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 * }} options
 */
function validateHandoffCore(options, mode) {
  const env = options.env ?? process.env;
  const inspectChanges = options.inspectChanges ?? inspectWorkspaceChanges;
  const claim = options.claim;

  let worktreeRoot;
  try {
    worktreeRoot = validateWorktreeRoot(env, options.repoPath, env.AGENT_KIT_ALLOWED_REPOS ?? "");
  } catch (error) {
    throw commitRunnerError(
      error instanceof Error ? error.message : String(error),
      "worktree-root-unavailable",
    );
  }

  let worktreePath;
  try {
    worktreePath = plannedWriteWorktreePath(
      worktreeRoot,
      options.githubRepo,
      options.issueNumber,
      String(claim.runId),
    );
  } catch (error) {
    throw commitRunnerError(
      error instanceof Error ? error.message : String(error),
      "preserved-worktree-invalid-state",
    );
  }

  if (!fs.existsSync(worktreePath)) {
    throw commitRunnerError("Preserved worktree does not exist", "preserved-worktree-missing");
  }
  assertNoSymlinkedAncestor(worktreePath, worktreeRoot);
  assertRegisteredWorktree({ repoPath: options.repoPath, worktreePath, env });

  const insideWorkTree = gitText(["rev-parse", "--is-inside-work-tree"], { cwd: worktreePath, env });
  if (insideWorkTree !== "true") {
    throw commitRunnerError("Preserved worktree is not a Git worktree", "preserved-worktree-invalid-state");
  }
  const branch = gitText(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: worktreePath, env });
  if (branch !== "HEAD") {
    throw commitRunnerError("Preserved worktree is not on a detached HEAD", "preserved-worktree-head-mismatch");
  }
  const head = gitText(["rev-parse", "HEAD"], { cwd: worktreePath, env });
  if (head !== claim.baseCommitSha) {
    throw commitRunnerError("Preserved worktree HEAD moved away from baseCommitSha", "preserved-worktree-head-mismatch");
  }

  assertNoUnsafeSymlinks(worktreePath);
  const identity = { worktreePath, worktreeRoot, inspection: null, changeSetDigest: null, baseCommitSha: head };
  if (mode === "identity-only") return identity;

  const inspection = inspectChanges({ worktreePath, projectProtectedPaths: loadProjectProtectedPaths(worktreePath), budget: DIFF_BUDGET, env });
  if (inspection.changedFileCount === 0) {
    throw commitRunnerError("Preserved worktree no longer has changes", "preserved-worktree-drift");
  }
  const changeSetDigest = computeChangeSetDigest(inspection.entries);
  if (
    inspection.changedFileCount !== claim.changedFileCount ||
    inspection.addedLines !== claim.addedLines ||
    inspection.deletedLines !== claim.deletedLines ||
    changeSetDigest !== claim.changeSetDigest
  ) {
    throw commitRunnerError("Preserved worktree drifted from the recorded change set", "preserved-worktree-drift");
  }

  assertGitIdentity({ worktreePath, env });

  return { worktreePath, worktreeRoot, inspection, changeSetDigest, baseCommitSha: head };
}

export function validateHandoffIdentity(options) {
  return validateHandoffCore(options, "identity-only");
}

export function validateHandoff(options) {
  return validateHandoffCore(options, "full");
}
