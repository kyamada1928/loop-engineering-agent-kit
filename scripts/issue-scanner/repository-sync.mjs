import { defaultExecText, resolveGitBinary } from "./github.mjs";

const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function skipped(reasonCode, extra = {}) {
  return { action: "skipped", reasonCode, ...extra };
}

function defaultBranchFrom(remoteShow) {
  const branch = remoteShow
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("HEAD branch:"))
    ?.replace("HEAD branch:", "")
    .trim();
  return branch && branch !== "(unknown)" && BRANCH_PATTERN.test(branch) && !branch.includes("..") ? branch : null;
}

/**
 * Pre-claim repository sync. Refreshes `origin/<default>` and fast-forwards the local default
 * branch only when the checkout is clean, on the default branch, and strictly behind. Every other
 * state is left untouched so the runner preflight still fails closed with its own reason code
 * (repository-dirty / -ahead / -diverged / default-branch-mismatch). Never resets or rebases.
 *
 * @param {{ repoPath: string, execText?: typeof defaultExecText, env?: NodeJS.ProcessEnv }} options
 * @returns {{ action: "fast-forwarded" | "up-to-date" | "skipped", reasonCode: string | null, behind?: number, ahead?: number, before?: string, after?: string }}
 */
export function syncRepositoryBeforeClaim({ repoPath, execText = defaultExecText, env = process.env }) {
  const git = resolveGitBinary(env);
  const run = (args) => execText(git, args, { cwd: repoPath });
  let defaultBranch;
  try {
    if (run(["status", "--porcelain"])) return skipped("repository-dirty");
    const currentBranch = run(["branch", "--show-current"]);
    defaultBranch = defaultBranchFrom(run(["remote", "show", "origin"]));
    if (!currentBranch || !defaultBranch) return skipped("default-branch-unknown");
    if (currentBranch !== defaultBranch) return skipped("default-branch-mismatch");
  } catch {
    return skipped("repository-inspection-failed");
  }
  try {
    run([
      "-c",
      "http.lowSpeedLimit=1000",
      "-c",
      "http.lowSpeedTime=30",
      "fetch",
      "--quiet",
      "--no-tags",
      "origin",
      `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`,
    ]);
  } catch {
    return skipped("origin-fetch-failed");
  }
  let behind;
  let ahead;
  try {
    [behind, ahead] = run(["rev-list", "--left-right", "--count", `origin/${defaultBranch}...${defaultBranch}`]).split(/\s+/).map(Number);
  } catch {
    return skipped("repository-inspection-failed");
  }
  if (!Number.isInteger(behind) || !Number.isInteger(ahead)) return skipped("repository-inspection-failed");
  if (ahead > 0) return skipped(behind > 0 ? "repository-diverged" : "repository-ahead", { ahead, behind });
  if (behind === 0) return { action: "up-to-date", reasonCode: null, ahead: 0, behind: 0 };
  try {
    if (run(["status", "--porcelain"])) return skipped("repository-dirty");
    const before = run(["rev-parse", "HEAD"]);
    run(["merge", "--ff-only", "--quiet", `origin/${defaultBranch}`]);
    const after = run(["rev-parse", "HEAD"]);
    return { action: "fast-forwarded", reasonCode: null, ahead: 0, behind, before, after };
  } catch {
    return skipped("fast-forward-failed", { ahead, behind });
  }
}
