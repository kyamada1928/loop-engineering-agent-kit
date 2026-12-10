import fs from "node:fs";
import {
  hasExactlyAgentState,
  validateAgentStateLabels,
} from "../agent-state-validator.mjs";
import { gitPreflight as defaultGitPreflight, resolveAllowedRepository } from "../codex-runner/preflight.mjs";
import { claimPath, readClaimMetadata, splitGitHubRepo } from "../issue-scanner/claim.mjs";
import { defaultExecText, resolveGhBinary, resolveGitBinary } from "../issue-scanner/github.mjs";
import { writeClaimExists } from "./claim.mjs";
import { WRITE_APPROVED_LABEL, implementationBranchName } from "./constants.mjs";
import { assertWriteLabelsConfigured } from "./labels.mjs";

export { assertWriteLabelsConfigured };

const PERMISSION_RANK = { NONE: 0, READ: 1, TRIAGE: 2, WRITE: 3, MAINTAIN: 4, ADMIN: 5 };

/**
 * @param {string} reasonCode
 * @param {Record<string, unknown>} [details]
 */
function blocked(reasonCode, details = {}) {
  return { ok: false, reasonCode, details };
}

/**
 * Map a gitPreflight failure message to a safe reason code.
 * @param {unknown} error
 */
export function classifyGitPreflightError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("working tree is not clean")) return "repository-dirty";
  if (message.includes("is not on default branch")) return "default-branch-mismatch";
  const aheadBehind = /Git branch is ahead (\d+) and behind (\d+)/.exec(message);
  if (aheadBehind) {
    const ahead = Number(aheadBehind[1]);
    const behind = Number(aheadBehind[2]);
    if (ahead > 0 && behind === 0) return "repository-ahead";
    if (behind > 0 && ahead === 0) return "repository-behind";
    return "repository-diverged";
  }
  return "repository-preflight-failed";
}

/**
 * Re-check Issue identity and label state immediately before mutating anything.
 * @param {{ number: number, state: string, labels: string[], isPullRequest: boolean }} issue
 * @param {number} expectedIssueNumber
 */
export function revalidateWriteIssue(issue, expectedIssueNumber) {
  if (issue.number !== expectedIssueNumber) return blocked("issue-identity-mismatch");
  if (issue.isPullRequest) return blocked("issue-became-pull-request");
  if (issue.state === "CLOSED") return blocked("issue-closed-before-run");
  if (issue.state !== "OPEN") return blocked("issue-state-changed-during-run");
  if (!validateAgentStateLabels(issue.labels).ok) return blocked("invalid-agent-label-state");
  if (!hasExactlyAgentState(issue.labels, WRITE_APPROVED_LABEL)) return blocked("write-approval-missing");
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
 * Shared with the M-11c commit runner, which repeats the branch/PR absence
 * checks immediately before it creates the fixed branch.
 * @param {{ repoPath: string, ref: string, execText: typeof defaultExecText, env?: NodeJS.ProcessEnv }} options
 */
export function refExists(options) {
  const git = resolveGitBinary(options.env);
  const output = options.execText(git, ["for-each-ref", "--format=%(refname)", options.ref], {
    cwd: options.repoPath,
  });
  return String(output).trim().length > 0;
}

/**
 * @param {{ githubRepo: string, branchName: string, execText: typeof defaultExecText, env?: NodeJS.ProcessEnv }} options
 */
export function remoteBranchExists(options) {
  const gh = resolveGhBinary(options.env);
  try {
    options.execText(gh, [
      "api",
      `repos/${options.githubRepo}/branches/${encodeURIComponent(options.branchName)}`,
      "--jq",
      ".name",
    ]);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/\b404\b/.test(message) || /Not Found/i.test(message) || /Branch not found/i.test(message)) return false;
    throw error;
  }
}

/**
 * @param {{ githubRepo: string, branchName: string, execText: typeof defaultExecText, env?: NodeJS.ProcessEnv }} options
 */
export function openPullRequestExists(options) {
  const gh = resolveGhBinary(options.env);
  const owner = options.githubRepo.split("/")[0];
  const raw = options.execText(gh, [
    "api",
    `repos/${options.githubRepo}/pulls?state=open&head=${owner}:${options.branchName}&per_page=100`,
  ]);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub pull request list response is invalid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("GitHub pull request list must be an array");
  return parsed.length > 0;
}

/**
 * Evaluate every M-11b write eligibility requirement.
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
export function evaluateWriteEligibility(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const gitPreflight = options.gitPreflight ?? defaultGitPreflight;
  const branchName = implementationBranchName(options.issueNumber);

  const identity = revalidateWriteIssue(options.issue, options.issueNumber);
  if (!identity.ok) return { ...identity, git: null };

  if (options.stateRoot) {
    const { owner, name } = splitGitHubRepo(options.githubRepo);
    const readOnlyClaimDir = claimPath(options.stateRoot, owner, name, options.issueNumber);
    if (!fs.existsSync(readOnlyClaimDir)) {
      return { ...blocked("read-only-analysis-missing"), git: null };
    }
    let readOnlyClaim;
    try {
      readOnlyClaim = readClaimMetadata(readOnlyClaimDir);
    } catch {
      return { ...blocked("read-only-analysis-missing"), git: null };
    }
    if (readOnlyClaim.state !== "analyzed") {
      return {
        ...blocked("read-only-analysis-missing", { readOnlyClaimState: readOnlyClaim.state }),
        git: null,
      };
    }
    if (writeClaimExists({ stateRoot: options.stateRoot, githubRepo: options.githubRepo, issueNumber: options.issueNumber })) {
      return { ...blocked("write-claim-conflict"), git: null };
    }
  }

  try {
    resolveAllowedRepository(options.repoPath, env);
  } catch {
    return { ...blocked("repository-not-allowlisted"), git: null };
  }

  let git;
  try {
    git = gitPreflight(options.repoPath);
  } catch (error) {
    return { ...blocked(classifyGitPreflightError(error)), git: null };
  }

  const viewerPermission = readViewerPermission({ githubRepo: options.githubRepo, execText, env });
  if ((PERMISSION_RANK[viewerPermission] ?? 0) < PERMISSION_RANK.WRITE) {
    return { ...blocked("insufficient-repository-permission", { viewerPermission }), git: null };
  }

  if (
    refExists({ repoPath: options.repoPath, ref: `refs/heads/${branchName}`, execText, env }) ||
    refExists({ repoPath: options.repoPath, ref: `refs/remotes/origin/${branchName}`, execText, env }) ||
    remoteBranchExists({ githubRepo: options.githubRepo, branchName, execText, env })
  ) {
    return { ...blocked("branch-already-exists"), git: null };
  }

  if (openPullRequestExists({ githubRepo: options.githubRepo, branchName, execText, env })) {
    return { ...blocked("open-pr-already-exists"), git: null };
  }

  return {
    ok: true,
    reasonCode: null,
    details: {
      agentState: WRITE_APPROVED_LABEL,
      viewerPermission,
      defaultBranch: git.defaultBranch,
      ahead: git.ahead,
      behind: git.behind,
    },
    git,
  };
}
