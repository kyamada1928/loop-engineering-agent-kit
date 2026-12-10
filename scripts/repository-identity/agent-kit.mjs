/*
 * GitHub identity of agent-kit itself.
 *
 * Local checkouts made before a GitHub rename keep the old origin URL, and GitHub
 * redirects it. Self-checks therefore accept every name this repository has had,
 * so an old checkout is never mistaken for another Fleet repository.
 */
export const CANONICAL_AGENT_KIT_GITHUB_REPO = "kyamada1928/loop-agent-kit";

export const LEGACY_AGENT_KIT_GITHUB_REPOS = Object.freeze(["kyamada1928/koki-agent-kit"]);

const KNOWN = new Set([CANONICAL_AGENT_KIT_GITHUB_REPO, ...LEGACY_AGENT_KIT_GITHUB_REPOS].map((value) => value.toLowerCase()));

export function isAgentKitGithubRepo(value) {
  return typeof value === "string" && KNOWN.has(value.trim().toLowerCase());
}
