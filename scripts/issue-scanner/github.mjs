import { execFileSync } from "node:child_process";
import { GITHUB_REPO_PATTERN } from "./constants.mjs";

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, input?: string }} [options]
 */
export function defaultExecText(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: options.cwd ?? process.cwd(),
    encoding: "utf8",
    input: options.input,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  }).trim();
}

/**
 * Resolve gh binary. Test-only override is gated on NODE_ENV=test.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveGhBinary(env = process.env) {
  if (env.NODE_ENV === "test" && env.AGENT_KIT_GH_BIN_FOR_TEST) {
    return env.AGENT_KIT_GH_BIN_FOR_TEST;
  }
  return "gh";
}

/**
 * Resolve git binary. Test-only override is gated on NODE_ENV=test.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveGitBinary(env = process.env) {
  if (env.NODE_ENV === "test" && env.AGENT_KIT_GIT_BIN_FOR_TEST) {
    return env.AGENT_KIT_GIT_BIN_FOR_TEST;
  }
  return "git";
}

/**
 * @param {string} githubRepo
 */
export function assertGitHubRepoSlug(githubRepo) {
  if (!GITHUB_REPO_PATTERN.test(githubRepo)) {
    throw new Error("GitHub repository slug is invalid");
  }
  return githubRepo;
}

/**
 * @param {{
 *   githubRepo: string,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function githubIdentityPreflight({ githubRepo, execText = defaultExecText, env = process.env }) {
  const slug = assertGitHubRepoSlug(githubRepo);
  const gh = resolveGhBinary(env);
  execText(gh, ["api", "user", "--jq", ".login"]);
  const repoView = JSON.parse(
    execText(gh, ["repo", "view", slug, "--json", "nameWithOwner,viewerPermission"]),
  );
  if (!repoView || typeof repoView !== "object") throw new Error("GitHub repo view response is invalid");
  const rank = { NONE: 0, READ: 1, TRIAGE: 2, WRITE: 3, MAINTAIN: 4, ADMIN: 5 };
  const permission = /** @type {{ viewerPermission?: string }} */ (repoView).viewerPermission;
  if ((rank[permission ?? "NONE"] ?? 0) < rank.READ) {
    throw new Error("GitHub viewerPermission must be READ or higher");
  }
  return slug;
}

/**
 * List open issues/PRs via GitHub REST. Caller must ignore body/title.
 * @param {{
 *   githubRepo: string,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function listOpenIssues({ githubRepo, execText = defaultExecText, env = process.env }) {
  const slug = assertGitHubRepoSlug(githubRepo);
  const gh = resolveGhBinary(env);
  const endpoint = `repos/${slug}/issues?state=open&per_page=100`;
  const raw = execText(gh, ["api", endpoint, "--paginate"]);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub issue list response is invalid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("GitHub issue list must be an array");
  return parsed;
}

/**
 * @param {{
 *   repoPath: string,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function readOriginUrl({ repoPath, execText = defaultExecText, env = process.env }) {
  const git = resolveGitBinary(env);
  try {
    return execText(git, ["remote", "get-url", "origin"], { cwd: repoPath });
  } catch {
    throw new Error("origin remote is required");
  }
}
