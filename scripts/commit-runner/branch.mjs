import { computeChangeSetDigest } from "../write-runner/digest.mjs";
import { inspectWorkspaceChanges } from "../write-runner/diff.mjs";
import { loadProjectProtectedPaths } from "../write-runner/protected-paths.mjs";
import { DIFF_BUDGET, implementationBranchName } from "./constants.mjs";
import { commitRunnerError, gitText } from "./git.mjs";

/**
 * Create and check out the fixed implementation branch inside the preserved
 * worktree, then prove nothing moved while doing so.
 *
 * `git switch -c` keeps the uncommitted change set in place: the branch is a
 * new ref at the detached HEAD, so `HEAD` must still be `baseCommitSha` and the
 * change set digest must still match afterwards.
 * @param {{
 *   worktreePath: string,
 *   issueNumber: number,
 *   baseCommitSha: string,
 *   defaultBranch: string,
 *   expectedDigest: string,
 *   env?: NodeJS.ProcessEnv,
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 * }} options
 */
export function createImplementationBranch(options) {
  const env = options.env ?? process.env;
  const inspectChanges = options.inspectChanges ?? inspectWorkspaceChanges;
  const branchName = implementationBranchName(options.issueNumber);
  if (branchName === options.defaultBranch) {
    throw commitRunnerError("Implementation branch must not be the default branch", "default-branch-mismatch");
  }

  gitText(["switch", "-c", branchName], { cwd: options.worktreePath, env });

  const current = gitText(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: options.worktreePath, env });
  if (current !== branchName) {
    throw commitRunnerError("Worktree is not on the implementation branch", "git-command-failed");
  }
  if (current === options.defaultBranch) {
    throw commitRunnerError("Worktree is on the default branch", "default-branch-mismatch");
  }
  const head = gitText(["rev-parse", "HEAD"], { cwd: options.worktreePath, env });
  if (head !== options.baseCommitSha) {
    throw commitRunnerError("Branch creation moved HEAD away from baseCommitSha", "preserved-worktree-head-mismatch");
  }

  const inspection = inspectChanges({
    worktreePath: options.worktreePath,
    projectProtectedPaths: loadProjectProtectedPaths(options.worktreePath),
    budget: DIFF_BUDGET,
    env,
  });
  const changeSetDigest = computeChangeSetDigest(inspection.entries);
  if (changeSetDigest !== options.expectedDigest) {
    throw commitRunnerError("Change set drifted while creating the branch", "preserved-worktree-drift");
  }

  return { branchName, inspection, changeSetDigest };
}
