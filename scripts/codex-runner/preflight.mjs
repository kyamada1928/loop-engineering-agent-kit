import fs from "node:fs";
import path from "node:path";
import { execText } from "./process.mjs";

export function rejectShellSyntax(label, value, { rejectBackslash = true } = {}) {
  const pattern = rejectBackslash ? /[;&|`$<>\\\n\r]/ : /[;&|`$<>\n\r]/;
  if (pattern.test(value)) throw new Error(`Unsafe value for --${label}`);
}

export function resolveWorkingDirectory(cwd) {
  rejectShellSyntax("cwd", cwd, { rejectBackslash: false });
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  return fs.realpathSync(resolved);
}

function assertGitRepository(repo) {
  if (!fs.existsSync(repo)) throw new Error("Repository path does not exist");
  if (!fs.statSync(repo).isDirectory()) throw new Error("Repository path is not a directory");
  if (!fs.existsSync(path.join(repo, ".git"))) throw new Error("Git repository check failed");
}

export function resolveAllowedRepository(repoArg, env) {
  if (!env.AGENT_KIT_ALLOWED_REPOS) throw new Error("AGENT_KIT_ALLOWED_REPOS is required");
  if (!fs.existsSync(repoArg)) throw new Error("Repository path does not exist");
  const requested = fs.realpathSync(repoArg);
  assertGitRepository(requested);
  const allowed = env.AGENT_KIT_ALLOWED_REPOS.split(path.delimiter)
    .filter(Boolean)
    .map((entry) => {
      if (!path.isAbsolute(entry)) throw new Error("AGENT_KIT_ALLOWED_REPOS entries must be absolute paths");
      if (!fs.existsSync(entry)) throw new Error("AGENT_KIT_ALLOWED_REPOS entry does not exist");
      return fs.realpathSync(entry);
    });
  if (allowed.length === 0) throw new Error("AGENT_KIT_ALLOWED_REPOS is required");
  if (!allowed.includes(requested)) throw new Error("Repository is not allowlisted");
  return requested;
}

export function gitPreflight(repo) {
  const inside = execText("git", ["rev-parse", "--is-inside-work-tree"], { cwd: repo });
  if (inside !== "true") throw new Error("Git repository check failed");
  let originUrl;
  try {
    originUrl = execText("git", ["remote", "get-url", "origin"], { cwd: repo });
  } catch {
    throw new Error("origin remote is required");
  }
  if (!originUrl) throw new Error("origin remote is required");
  const dirty = execText("git", ["status", "--porcelain"], { cwd: repo });
  if (dirty) throw new Error("Git working tree is not clean");
  const currentBranch = execText("git", ["branch", "--show-current"], { cwd: repo });
  if (!currentBranch) throw new Error("Current branch could not be determined");
  const remoteShow = execText("git", ["remote", "show", "origin"], { cwd: repo });
  const defaultBranch = remoteShow
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("HEAD branch:"))
    ?.replace("HEAD branch:", "")
    .trim();
  if (!defaultBranch || defaultBranch === "(unknown)") throw new Error("Default branch could not be determined");
  if (currentBranch !== defaultBranch) throw new Error(`Current branch ${currentBranch} is not on default branch ${defaultBranch}`);
  let sourceCommit;
  try {
    sourceCommit = execText("git", ["rev-parse", "--verify", `origin/${defaultBranch}`], { cwd: repo });
  } catch {
    throw new Error("origin/default branch does not exist");
  }
  const counts = execText("git", ["rev-list", "--left-right", "--count", `origin/${defaultBranch}...${currentBranch}`], { cwd: repo });
  const [behindText, aheadText] = counts.split(/\s+/);
  const ahead = Number(aheadText);
  const behind = Number(behindText);
  if (ahead !== 0 || behind !== 0) throw new Error(`Git branch is ahead ${ahead} and behind ${behind}`);
  return { originUrl, currentBranch, defaultBranch, ahead, behind, sourceCommit };
}

export function parseGitHubRepo(originUrl) {
  const httpsMatch = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(originUrl);
  const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(originUrl);
  const match = httpsMatch ?? sshMatch;
  if (!match) throw new Error("origin remote must be a supported GitHub URL");
  return `${match[1]}/${match[2]}`;
}

export function githubPreflight(githubRepo) {
  execText("gh", ["api", "user", "--jq", ".login"], { cwd: process.cwd() });
  const repoView = JSON.parse(execText("gh", ["repo", "view", githubRepo, "--json", "nameWithOwner,viewerPermission"], { cwd: process.cwd() }));
  const rank = { NONE: 0, READ: 1, TRIAGE: 2, WRITE: 3, MAINTAIN: 4, ADMIN: 5 };
  if ((rank[repoView.viewerPermission] ?? 0) < rank.READ) throw new Error("GitHub viewerPermission must be READ or higher");
}
