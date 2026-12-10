import { defaultExecText, resolveGhBinary } from "../issue-scanner/github.mjs";
import { gitText, gitRaw } from "../commit-runner/git.mjs";

function err(message, reasonCode) {
  const error = new Error(message);
  error.reasonCode = reasonCode;
  return error;
}

export function pushFixedBranch({ worktreePath, branchName, env, gitRun = gitRaw }) {
  gitRun(["push", "-u", "origin", branchName], { cwd: worktreePath, env });
  return true;
}

export function readRemoteSha({ worktreePath, branchName, env, gitRead = gitText }) {
  return gitRead(["ls-remote", "--heads", "origin", branchName], { cwd: worktreePath, env }).split(/\s+/)[0] ?? "";
}

export function buildDraftPrBody({ issueNumber, changedFileCount, addedLines, deletedLines }) {
  return [
    `Related to #${issueNumber}`,
    "",
    "Automated implementation prepared for human review.",
    "",
    `Changed files: ${changedFileCount}`,
    `Added lines: ${addedLines}`,
    `Deleted lines: ${deletedLines}`,
    "",
    "Verification: passed",
    "",
    "Human review and manual merge are required.",
    "Automatic merge is disabled.",
  ].join("\n");
}

export function createDraftPr({ githubRepo, issueNumber, base, head, claim, execText = defaultExecText, env }) {
  const gh = resolveGhBinary(env);
  const title = `Agent implementation for issue #${issueNumber}`;
  const body = buildDraftPrBody({
    issueNumber,
    changedFileCount: claim.changedFileCount,
    addedLines: claim.addedLines,
    deletedLines: claim.deletedLines,
  });
  execText(gh, [
    "pr",
    "create",
    "--repo",
    githubRepo,
    "--base",
    base,
    "--head",
    head,
    "--title",
    title,
    "--body",
    body,
    "--draft",
  ]);
  return true;
}

export function listOpenPrsForHead({ githubRepo, branchName, execText = defaultExecText, env }) {
  const gh = resolveGhBinary(env);
  const raw = execText(gh, [
    "api",
    `repos/${githubRepo}/pulls?state=open&head=${githubRepo.split("/")[0]}:${encodeURIComponent(branchName)}&per_page=100`,
  ]);
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("GitHub pull list response is invalid JSON");
  return parsed;
}

export function verifyDraftPr({ githubRepo, branchName, defaultBranch, commitSha, execText = defaultExecText, env }) {
  const prs = listOpenPrsForHead({ githubRepo, branchName, execText, env });
  if (prs.length !== 1) throw err("Expected exactly one open pull request for the branch", "draft-pr-verification-failed");
  const pr = prs[0];
  const number = pr?.number;
  if (!Number.isInteger(number) || number < 1) throw err("Pull request number is invalid", "draft-pr-verification-failed");
  if (pr.state !== "open" || pr.draft !== true) throw err("Pull request is not an open draft", "draft-pr-verification-failed");
  if (pr.base?.ref !== defaultBranch || pr.head?.ref !== branchName) {
    throw err("Pull request base/head does not match fixed specification", "draft-pr-verification-failed");
  }
  if (pr.head?.sha !== commitSha) throw err("Pull request head SHA does not match claim", "draft-pr-verification-failed");
  return { number };
}
