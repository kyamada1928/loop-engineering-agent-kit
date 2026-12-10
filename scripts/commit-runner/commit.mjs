import { computeChangeSetDigest } from "../write-runner/digest.mjs";
import { inspectWorkspaceChanges } from "../write-runner/diff.mjs";
import { loadProjectProtectedPaths } from "../write-runner/protected-paths.mjs";
import { COMMIT_TIMEOUT_MS, DIFF_BUDGET, commitMessage } from "./constants.mjs";
import { commitRunnerError, gitRaw, gitText, splitNul } from "./git.mjs";

/** Stage at most this many pathspecs per `git add` invocation. */
const STAGE_CHUNK = 50;

/**
 * @param {readonly string[]} left
 * @param {readonly string[]} right
 */
function sameSet(left, right) {
  if (left.length !== right.length) return false;
  const sorted = (values) => [...values].sort();
  const a = sorted(left);
  const b = sorted(right);
  return a.every((value, index) => value === b[index]);
}

/**
 * Stage exactly the verified change set and create the single fixed commit.
 *
 * Only the inspected paths are staged: never `git add -A`, never `git commit -a`,
 * so a path that appeared after inspection cannot ride along. `:(literal)`
 * pathspec magic keeps a filename containing glob characters from matching
 * anything else.
 * @param {{
 *   worktreePath: string,
 *   issueNumber: number,
 *   branchName: string,
 *   baseCommitSha: string,
 *   entries: readonly { path: string }[],
 *   expectedDigest: string,
 *   env?: NodeJS.ProcessEnv,
 *   inspectChanges?: typeof inspectWorkspaceChanges,
 * }} options
 */
export function commitChangeSet(options) {
  const env = options.env ?? process.env;
  const inspectChanges = options.inspectChanges ?? inspectWorkspaceChanges;
  const cwd = options.worktreePath;
  const paths = options.entries.map((entry) => entry.path);
  if (paths.length === 0) throw commitRunnerError("Refusing to create an empty commit", "no-changes-produced");
  const message = commitMessage(options.issueNumber);

  for (let index = 0; index < paths.length; index += STAGE_CHUNK) {
    const chunk = paths.slice(index, index + STAGE_CHUNK).map((value) => `:(literal)${value}`);
    gitText(["add", "--", ...chunk], { cwd, env });
  }

  const staged = splitNul(gitRaw(["diff", "--cached", "--name-only", "-z", "HEAD", "--"], { cwd, env }));
  if (!sameSet(staged, paths)) {
    throw commitRunnerError("Staged paths do not match the verified change set", "preserved-worktree-drift");
  }
  const unstaged = splitNul(gitRaw(["diff", "--name-only", "-z", "--"], { cwd, env }));
  if (unstaged.length > 0) {
    throw commitRunnerError("Worktree has unstaged changes after staging", "preserved-worktree-drift");
  }
  const untracked = splitNul(gitRaw(["ls-files", "--others", "--exclude-standard", "-z"], { cwd, env }));
  if (untracked.length > 0) {
    throw commitRunnerError("Worktree has untracked files after staging", "preserved-worktree-drift");
  }

  const stagedInspection = inspectChanges({
    worktreePath: cwd,
    projectProtectedPaths: loadProjectProtectedPaths(cwd),
    budget: DIFF_BUDGET,
    env,
  });
  if (computeChangeSetDigest(stagedInspection.entries) !== options.expectedDigest) {
    throw commitRunnerError("Staged change set does not match the verified digest", "preserved-worktree-drift");
  }

  try {
    gitText(["commit", "-m", message], { cwd, env, timeoutMs: COMMIT_TIMEOUT_MS });
  } catch (error) {
    throw commitRunnerError(error instanceof Error ? error.message : String(error), "commit-failed");
  }

  const commitSha = gitText(["rev-parse", "HEAD"], { cwd, env });
  const lineage = gitText(["rev-list", "--parents", "-n", "1", "HEAD"], { cwd, env }).split(" ");
  if (lineage.length !== 2 || lineage[0] !== commitSha || lineage[1] !== options.baseCommitSha) {
    throw commitRunnerError("Commit parent is not the recorded base commit", "commit-failed");
  }
  if (gitText(["log", "-1", "--format=%B"], { cwd, env }) !== message) {
    throw commitRunnerError("Commit message is not the fixed message", "commit-failed");
  }
  if (gitText(["status", "--porcelain"], { cwd, env }) !== "") {
    throw commitRunnerError("Worktree is not clean after the commit", "commit-failed");
  }
  if (gitText(["rev-parse", "--abbrev-ref", "HEAD"], { cwd, env }) !== options.branchName) {
    throw commitRunnerError("Worktree left the implementation branch", "commit-failed");
  }

  return { commitSha, message };
}
