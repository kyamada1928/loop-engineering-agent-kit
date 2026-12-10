import { normalizeProductRepoIdentity } from "../repository-identity/product-loop.mjs";

function identity(value) {
  try {
    return normalizeProductRepoIdentity(value).repoKey;
  } catch {
    return null;
  }
}

function repositoryName(value) {
  if (typeof value === "string") return value;
  return value?.nameWithOwner ?? value?.full_name ?? null;
}

function isExactPullRequest(sourceIssue, repository, pullRequestNumber) {
  if (!sourceIssue?.pull_request || sourceIssue.number !== pullRequestNumber) return false;
  const sourceRepository = repositoryName(sourceIssue.repository);
  return Boolean(sourceRepository && identity(sourceRepository) === identity(repository));
}

/**
 * Combine closing references with GitHub Issue timeline cross-references.
 * A cross-reference is accepted only when it names this exact PR/repository
 * and was recorded no later than the PR merge event.
 */
export function resolveLinkedIssues({ repository, issueNumber, pullRequestNumber, mergedAt, closingIssuesReferences = [], timelineEvents = [] } = {}) {
  if (typeof repository !== "string" || !Number.isInteger(issueNumber) || !Number.isInteger(pullRequestNumber)) return [];
  const repositoryIdentity = identity(repository);
  if (!repositoryIdentity) return [];
  const links = new Map();
  for (const reference of closingIssuesReferences) {
    const linkedRepository = repositoryName(reference.repository);
    if (reference.number === issueNumber && linkedRepository && identity(linkedRepository) === repositoryIdentity) {
      links.set(issueNumber, { number: issueNumber, repository: linkedRepository, relationship: "closing-reference", linkedAt: null });
    }
  }

  const mergeTime = typeof mergedAt === "string" ? Date.parse(mergedAt) : Number.NaN;
  for (const event of timelineEvents) {
    const linkedAt = typeof event?.created_at === "string" ? Date.parse(event.created_at) : Number.NaN;
    const sourceIssue = event?.source?.issue;
    if (event?.event !== "cross-referenced" || !Number.isFinite(mergeTime) || !Number.isFinite(linkedAt) || linkedAt > mergeTime) continue;
    if (!isExactPullRequest(sourceIssue, repository, pullRequestNumber)) continue;
    links.set(issueNumber, {
      number: issueNumber,
      repository: repositoryName(sourceIssue.repository),
      relationship: "cross-referenced",
      linkedAt: event.created_at,
    });
  }
  return [...links.values()];
}
