import { parseGitHubRepo, gitPreflight as defaultGitPreflight } from "../codex-runner/preflight.mjs";
import { readOriginUrl, defaultExecText } from "../issue-scanner/github.mjs";
import { validateStateRoot, kitRepositoryRoot } from "../issue-scanner/state-root.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { readWriteClaim, splitGitHubRepo } from "../write-runner/claim.mjs";
import { validatePublishWorktree } from "../publish-runner/preflight.mjs";

function reasonCodeOf(error) {
  if (error && typeof error === "object" && typeof error.reasonCode === "string") return error.reasonCode;
  return null;
}

function targetError(message, reasonCode) {
  const error = new Error(message);
  error.reasonCode = reasonCode;
  return error;
}

/**
 * Resolve the post-commit artifact that Quality Gate must evaluate.
 *
 * This is intentionally claim-backed and internal to the production write
 * pipeline. Quality Gate's CLI still rejects arbitrary filesystem targets.
 * @param {{
 *   repoKey: string,
 *   issueNumber: number,
 *   expectedCommitSha: string,
 *   env?: NodeJS.ProcessEnv,
 *   execText?: typeof defaultExecText,
 *   kitRoot?: string,
 *   gitPreflight?: typeof defaultGitPreflight,
 * }} options
 */
export function resolvePostCommitQualityGateTarget(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText, env }));
  const stateRoot = validateStateRoot(env, {
    sourceRepo: repoPath,
    allowedReposText: env.AGENT_KIT_ALLOWED_REPOS,
    kitRoot: options.kitRoot ?? kitRepositoryRoot(),
  });
  const { owner, name } = splitGitHubRepo(githubRepo);
  const claim = readWriteClaim({ stateRoot, githubRepo, issueNumber: options.issueNumber });
  if (claim.state !== "committed") {
    throw targetError("Write claim is not committed", "write-claim-not-committed");
  }
  if (claim.repositoryOwner !== owner || claim.repositoryName !== name || claim.issueNumber !== options.issueNumber) {
    throw targetError("Write claim ownership mismatch", "preserved-worktree-ownership-mismatch");
  }
  if (claim.commitSha !== options.expectedCommitSha) {
    throw targetError("Write claim commit does not match committed result", "quality-gate-target-sha-mismatch");
  }
  const git = (options.gitPreflight ?? defaultGitPreflight)(repoPath);
  const worktree = validatePublishWorktree({
    repoPath,
    githubRepo,
    issueNumber: options.issueNumber,
    claim,
    defaultBranch: git.defaultBranch,
    execText,
    env,
  });
  if (!worktree.ok) {
    throw targetError("Committed worktree failed Quality Gate target validation", worktree.reasonCode ?? "quality-gate-target-invalid");
  }
  return {
    repoPath: worktree.details.worktreePath,
    githubRepo,
    runId: String(claim.runId),
    branchName: String(claim.branchName),
    commitSha: String(claim.commitSha),
  };
}

export function qualityGateTargetFailure(error) {
  return reasonCodeOf(error) ?? "quality-gate-target-invalid";
}
