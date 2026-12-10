import { describe, expect, it } from "vitest";
// @ts-expect-error Scripts are ESM JavaScript; this test verifies runtime exports.
import { resolveLinkedIssues } from "../scripts/terminal-state-reconciler/github-issue-links.mjs";

describe("GitHub linked issue evidence", () => {
  const mergedAt = "2026-07-30T08:55:17Z";
  const crossReference = {
    event: "cross-referenced",
    created_at: "2026-07-30T08:27:14Z",
    source: {
      issue: {
        number: 6,
        repository: { full_name: "kyamada1928/idea-foundry" },
        pull_request: { url: "https://api.github.com/repos/kyamada1928/idea-foundry/pulls/6" },
      },
    },
  };

  it("recognizes a same-repository cross-reference to the exact merged PR", () => {
    expect(resolveLinkedIssues({ repository: "idea-foundry", issueNumber: 4, pullRequestNumber: 6, mergedAt, timelineEvents: [crossReference] })).toEqual([
      { number: 4, repository: "kyamada1928/idea-foundry", relationship: "cross-referenced", linkedAt: "2026-07-30T08:27:14Z" },
    ]);
  });

  it("keeps closing-issue references as authoritative links", () => {
    expect(resolveLinkedIssues({
      pullRequestNumber: 6,
      repository: "idea-foundry",
      issueNumber: 4,
      mergedAt,
      closingIssuesReferences: [{ number: 4, repository: { nameWithOwner: "kyamada1928/idea-foundry" } }],
    })).toEqual([{ number: 4, repository: "kyamada1928/idea-foundry", relationship: "closing-reference", linkedAt: null }]);
  });

  it("rejects unrelated PRs, other repositories, non-PR references, and references made after merge", () => {
    const events = [
      crossReference,
      { ...crossReference, source: { issue: { ...crossReference.source.issue, number: 7 } } },
      { ...crossReference, source: { issue: { ...crossReference.source.issue, repository: { full_name: "other/repo" } } } },
      { ...crossReference, source: { issue: { ...crossReference.source.issue, pull_request: undefined } } },
      { ...crossReference, created_at: "2026-07-30T09:00:00Z" },
    ];
    expect(resolveLinkedIssues({ repository: "idea-foundry", issueNumber: 4, pullRequestNumber: 6, mergedAt, timelineEvents: events })).toEqual([
      { number: 4, repository: "kyamada1928/idea-foundry", relationship: "cross-referenced", linkedAt: "2026-07-30T08:27:14Z" },
    ]);
  });

  it("fails closed for unknown repository identities", () => {
    const unknownRepositoryReference = {
      ...crossReference,
      source: {
        issue: {
          ...crossReference.source.issue,
          repository: { full_name: "unrecognized/repository" },
        },
      },
    };
    expect(resolveLinkedIssues({
      repository: "unrecognized/repository",
      issueNumber: 4,
      pullRequestNumber: 6,
      mergedAt,
      timelineEvents: [unknownRepositoryReference],
    })).toEqual([]);
  });
});
