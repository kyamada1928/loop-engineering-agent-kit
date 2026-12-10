import { execFileSync as nodeExecFileSync } from "node:child_process";

export function runGit(repoPath, args, execFileSync = nodeExecFileSync) {
  return execFileSync("git", ["-C", repoPath, ...args], {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function tryGit(repoPath, args, execFileSync) {
  try {
    return runGit(repoPath, args, execFileSync);
  } catch {
    return null;
  }
}

export function parseGithubOwnerRepo(remoteUrl) {
  const trimmed = String(remoteUrl || "").trim();
  const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;

  const httpsMatch = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;

  return null;
}

export function readGitMetadata(repoPath, execFileSync) {
  const topLevel = tryGit(repoPath, ["rev-parse", "--show-toplevel"], execFileSync);
  if (!topLevel) return { ok: false, reason: "malformed-git-metadata" };

  const origin = tryGit(repoPath, ["config", "--get", "remote.origin.url"], execFileSync);
  if (!origin) return { ok: false, reason: "missing-origin", topLevel };

  const githubOwnerRepo = parseGithubOwnerRepo(origin);
  if (!githubOwnerRepo) return { ok: false, reason: "non-github-origin", topLevel };

  const remoteHead = tryGit(repoPath, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], execFileSync);
  const currentBranch = tryGit(repoPath, ["branch", "--show-current"], execFileSync);
  const defaultBranch = remoteHead ? remoteHead.replace(/^origin\//, "") : null;

  return {
    ok: true,
    topLevel,
    origin,
    githubOwnerRepo,
    defaultBranch,
    currentBranch,
    canonicalCheckout: Boolean(defaultBranch && currentBranch && defaultBranch === currentBranch),
  };
}
