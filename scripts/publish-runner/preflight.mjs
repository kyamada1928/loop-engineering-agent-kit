import { hasExactlyAgentState, validateAgentStateLabels } from "../agent-state-validator.mjs";
import { gitPreflight as defaultGitPreflight, resolveAllowedRepository } from "../codex-runner/preflight.mjs";
import { claimPath, readClaimMetadata } from "../issue-scanner/claim.mjs";
import { defaultExecText, resolveGhBinary } from "../issue-scanner/github.mjs";
import { readWriteClaim, splitGitHubRepo } from "../write-runner/claim.mjs";
import { openPullRequestExists, remoteBranchExists, classifyGitPreflightError } from "../write-runner/eligibility.mjs";
import { plannedWriteWorktreePath, validateWorktreeRoot } from "../write-runner/worktree.mjs";
import { assertRegisteredWorktree } from "../commit-runner/handoff.mjs";
import { commitMessage } from "../commit-runner/constants.mjs";
import { gitText } from "../commit-runner/git.mjs";
import { IMPLEMENTING_LABEL, implementationBranchName } from "./constants.mjs";

const PERMISSION_RANK = { NONE: 0, READ: 1, TRIAGE: 2, WRITE: 3, MAINTAIN: 4, ADMIN: 5 };

function blocked(reasonCode, details = {}) {
  return { ok: false, reasonCode, details };
}

function isSha(value) {
  return typeof value === "string" && (/^[0-9a-f]{40}$/.test(value) || /^[0-9a-f]{64}$/.test(value));
}

function reasonCodeOf(error) {
  if (error && typeof error === "object" && "reasonCode" in error) {
    const value = /** @type {{ reasonCode?: unknown }} */ (error).reasonCode;
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/**
 * @param {{ number: number, state: string, labels: string[], isPullRequest: boolean }} issue
 * @param {number} expectedIssueNumber
 */
export function revalidatePublishIssue(issue, expectedIssueNumber) {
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
export function readViewerPermission(options) {
  const gh = resolveGhBinary(options.env);
  const raw = options.execText(gh, ["api", `repos/${options.githubRepo}`, "--jq", ".permissions"]);
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "NONE";
  if (parsed.admin === true) return "ADMIN";
  if (parsed.maintain === true) return "MAINTAIN";
  if (parsed.push === true) return "WRITE";
  if (parsed.triage === true) return "TRIAGE";
  if (parsed.pull === true) return "READ";
  return "NONE";
}

/**
 * @param {{ stateRoot: string, githubRepo: string, issueNumber: number }} options
 */
export function loadCommittedWriteClaim(options) {
  let claim;
  try {
    claim = readWriteClaim(options);
  } catch {
    const error = new Error("Write claim is missing or unreadable");
    error.reasonCode = "preserved-worktree-invalid-state";
    throw error;
  }
  if (claim.state !== "committed") {
    const error = new Error("Write claim is not in state committed");
    error.reasonCode = "write-claim-not-committed";
    throw error;
  }
  return claim;
}

/**
 * @param {{
 *   repoPath: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   claim: Record<string, unknown>,
 *   defaultBranch: string,
 *   execText: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function validatePublishWorktree(options) {
  const { repoPath, githubRepo, issueNumber, claim, defaultBranch, env } = options;
  const branchName = implementationBranchName(issueNumber);
  if (claim.branchName !== branchName) return blocked("branch-name-mismatch");
  if (!isSha(claim.commitSha)) return blocked("commit-sha-invalid");
  if (!isSha(claim.baseCommitSha)) return blocked("base-commit-sha-invalid");
  if (branchName === defaultBranch) return blocked("default-branch-push-rejected");

  let worktreeRoot;
  try {
    worktreeRoot = validateWorktreeRoot(env ?? process.env, repoPath, (env ?? process.env).AGENT_KIT_ALLOWED_REPOS ?? "");
    const worktreePath = plannedWriteWorktreePath(worktreeRoot, githubRepo, issueNumber, String(claim.runId));
    assertRegisteredWorktree({ repoPath, worktreePath, env });
    if (gitText(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: worktreePath, env }) !== branchName) {
      return blocked("local-branch-mismatch");
    }
    if (gitText(["rev-parse", "HEAD"], { cwd: worktreePath, env }) !== claim.commitSha) return blocked("head-sha-mismatch");
    if (gitText(["status", "--porcelain"], { cwd: worktreePath, env }) !== "") return blocked("worktree-dirty");
    if (gitText(["rev-parse", "HEAD^"], { cwd: worktreePath, env }) !== claim.baseCommitSha) {
      return blocked("commit-parent-mismatch");
    }
    if (gitText(["log", "-1", "--format=%s"], { cwd: worktreePath, env }) !== commitMessage(issueNumber)) {
      return blocked("commit-message-mismatch");
    }
    return { ok: true, reasonCode: null, details: { worktreePath } };
  } catch (error) {
    return blocked(reasonCodeOf(error) ?? "preserved-worktree-invalid-state");
  }
}

/**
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
export function evaluatePublishEligibility(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const branchName = implementationBranchName(options.issueNumber);
  const identity = revalidatePublishIssue(options.issue, options.issueNumber);
  if (!identity.ok) return { ...identity, git: null, claim: null, worktreePath: null };
  if (!options.stateRoot) return { ...blocked("state-root-unavailable"), git: null, claim: null, worktreePath: null };

  const { owner, name } = splitGitHubRepo(options.githubRepo);
  let readOnlyClaim;
  try {
    readOnlyClaim = readClaimMetadata(claimPath(options.stateRoot, owner, name, options.issueNumber));
  } catch {
    return { ...blocked("read-only-analysis-missing"), git: null, claim: null, worktreePath: null };
  }
  if (readOnlyClaim.state !== "analyzed") return { ...blocked("read-only-analysis-missing"), git: null, claim: null, worktreePath: null };

  let claim;
  try {
    claim = loadCommittedWriteClaim({ stateRoot: options.stateRoot, githubRepo: options.githubRepo, issueNumber: options.issueNumber });
  } catch (error) {
    return { ...blocked(reasonCodeOf(error) ?? "write-claim-not-committed"), git: null, claim: null, worktreePath: null };
  }
  if (claim.repositoryOwner !== owner || claim.repositoryName !== name || claim.issueNumber !== options.issueNumber) {
    return { ...blocked("preserved-worktree-ownership-mismatch"), git: null, claim, worktreePath: null };
  }

  try {
    resolveAllowedRepository(options.repoPath, env);
  } catch {
    return { ...blocked("repository-not-allowlisted"), git: null, claim, worktreePath: null };
  }
  let git;
  try {
    git = (options.gitPreflight ?? defaultGitPreflight)(options.repoPath);
  } catch (error) {
    return { ...blocked(classifyGitPreflightError(error)), git: null, claim, worktreePath: null };
  }
  const permission = readViewerPermission({ githubRepo: options.githubRepo, execText, env });
  if ((PERMISSION_RANK[permission] ?? 0) < PERMISSION_RANK.WRITE) {
    return { ...blocked("insufficient-repository-permission"), git: null, claim, worktreePath: null };
  }
  const worktree = validatePublishWorktree({ repoPath: options.repoPath, githubRepo: options.githubRepo, issueNumber: options.issueNumber, claim, defaultBranch: git.defaultBranch, execText, env });
  if (!worktree.ok) return { ...worktree, git: null, claim, worktreePath: null };
  if (remoteBranchExists({ githubRepo: options.githubRepo, branchName, execText, env })) {
    return { ...blocked("remote-branch-already-exists"), git: null, claim, worktreePath: null };
  }
  if (openPullRequestExists({ githubRepo: options.githubRepo, branchName, execText, env })) {
    return { ...blocked("open-pr-already-exists"), git: null, claim, worktreePath: null };
  }
  return { ok: true, reasonCode: null, details: { defaultBranch: git.defaultBranch }, git, claim, worktreePath: worktree.details.worktreePath };
}
