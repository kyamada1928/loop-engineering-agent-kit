import { describe, expect, it } from "vitest";

async function importState() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/write-attempt/state.mjs");
}

const issue = (labels: string[]) => ({ state: "OPEN", labels: labels.map((name) => ({ name })) });
const claim = (patch: Record<string, unknown> = {}) => ({
  state: "implementing",
  runId: "run-1",
  repositoryOwner: "acme",
  repositoryName: "widgets",
  issueNumber: 12,
  ...patch,
});
const dispatch = (patch: Record<string, unknown> = {}) => ({
  state: "processing",
  repositoryOwner: "acme",
  repositoryName: "widgets",
  issueNumber: 12,
  ...patch,
});

describe("write attempt state resolver", () => {
  it.each([
    {
      name: "pending dispatch with no claim is a new write",
      input: { issue: issue(["agent:write-approved"]), dispatch: dispatch({ state: "pending" }), claim: null },
      expected: { classification: "NEW_WRITE", allowedNextAction: "START_NEW_ATTEMPT" },
    },
    {
      name: "processing dispatch with clean implementing claim is resumable",
      input: { issue: issue(["agent:implementing"]), dispatch: dispatch(), claim: claim(), worktree: { clean: true } },
      expected: { classification: "RESUMABLE_PRE_IMPLEMENTATION", allowedNextAction: "RESUME_EXISTING_ATTEMPT" },
    },
    {
      name: "pending dispatch with claim and allowed transient reason is resumable",
      input: {
        issue: issue(["agent:implementing"]),
        dispatch: dispatch({ state: "pending", lastReasonCode: "global-execution-lock-conflict" }),
        claim: claim(),
        worktree: { clean: true },
      },
      expected: { classification: "RESUMABLE_PRE_IMPLEMENTATION", allowedNextAction: "RESUME_EXISTING_ATTEMPT" },
    },
    {
      name: "same-attempt dead stale lock is resumable with reconciliation",
      input: {
        issue: issue(["agent:implementing"]),
        dispatch: dispatch(),
        claim: claim(),
        worktree: { clean: true },
        lock: {
          exists: true,
          metadata: { schemaVersion: 1, action: "issue-workspace-write", githubRepo: "acme/widgets", issueNumber: 12, pid: 999999, startedAt: "2026-07-30T00:00:00.000Z" },
          pidAlive: false,
          stale: true,
        },
      },
      expected: { classification: "RESUMABLE_PRE_IMPLEMENTATION", lockClassification: "STALE_SAME_ATTEMPT", allowedNextAction: "RESUME_EXISTING_ATTEMPT" },
    },
    {
      name: "same-attempt live lock blocks",
      input: {
        issue: issue(["agent:implementing"]),
        dispatch: dispatch(),
        claim: claim(),
        worktree: { clean: true },
        lock: {
          exists: true,
          metadata: { schemaVersion: 1, action: "issue-workspace-write", githubRepo: "acme/widgets", issueNumber: 12, pid: 123, startedAt: "2026-07-30T00:00:00.000Z" },
          pidAlive: true,
          stale: false,
        },
      },
      expected: { classification: "BLOCKED_ACTIVE_LOCK", lockClassification: "ACTIVE_SAME_ATTEMPT", allowedNextAction: "WAIT" },
    },
    {
      name: "different-attempt lock blocks",
      input: {
        issue: issue(["agent:implementing"]),
        dispatch: dispatch(),
        claim: claim(),
        worktree: { clean: true },
        lock: {
          exists: true,
          metadata: { schemaVersion: 1, action: "issue-workspace-write", githubRepo: "acme/other", issueNumber: 12, pid: 999999, startedAt: "2026-07-30T00:00:00.000Z" },
          pidAlive: false,
          stale: true,
        },
      },
      expected: { classification: "BLOCKED_ACTIVE_LOCK", lockClassification: "STALE_OTHER_ATTEMPT", allowedNextAction: "WAIT" },
    },
    {
      name: "malformed lock blocks",
      input: { issue: issue(["agent:implementing"]), dispatch: dispatch(), claim: claim(), worktree: { clean: true }, lock: { exists: true, malformed: true } },
      expected: { classification: "BLOCKED_ACTIVE_LOCK", lockClassification: "MALFORMED", allowedNextAction: "WAIT" },
    },
    {
      name: "dirty pre-implementation worktree requires recovery",
      input: { issue: issue(["agent:implementing"]), dispatch: dispatch(), claim: claim(), worktree: { clean: false } },
      expected: { classification: "RECOVERY_REQUIRED", reasonCode: "interrupted-worktree-dirty" },
    },
    {
      name: "committed claim does not return to implementation",
      input: { issue: issue(["agent:implementing"]), dispatch: dispatch(), claim: claim({ commitSha: "a".repeat(40) }), worktree: { clean: true } },
      expected: { classification: "COMMITTED", allowedNextAction: "CONTINUE_POST_COMMIT" },
    },
    {
      name: "implemented claim continues post-implementation without pre-write resume",
      input: {
        issue: issue(["agent:implementing"]),
        dispatch: dispatch(),
        claim: claim({ state: "implemented", reasonCode: "implemented-pending-commit", executionStage: "implementation-completed", changedFileCount: 12 }),
        worktree: { clean: false },
      },
      expected: { classification: "IMPLEMENTED_PENDING_COMMIT", reasonCode: "implemented-pending-commit", allowedNextAction: "CONTINUE_POST_IMPLEMENTATION" },
    },
    {
      name: "PR claim is review state",
      input: { issue: issue(["agent:implementing"]), dispatch: dispatch(), claim: claim({ pullRequestNumber: 6, commitSha: "a".repeat(40) }), worktree: { clean: true } },
      expected: { classification: "PR_OPEN", allowedNextAction: "WAIT_FOR_REVIEW" },
    },
    {
      name: "agent done is terminal",
      input: { issue: issue(["agent:done"]), dispatch: dispatch({ state: "consumed" }), claim: claim({ state: "merged", pullRequestNumber: 6, commitSha: "a".repeat(40) }) },
      expected: { classification: "TERMINAL_SUCCESS", allowedNextAction: "NONE" },
    },
    {
      name: "run id mismatch blocks integrity",
      input: { issue: issue(["agent:implementing"]), dispatch: dispatch(), claim: claim({ runId: "other" }), expectedRunId: "run-1", worktree: { clean: true } },
      expected: { classification: "BLOCKED_INTEGRITY", reasonCode: "write-claim-run-id-mismatch" },
    },
  ])("$name", async ({ input, expected }) => {
    const { evaluateWriteAttemptState } = await importState();
    expect(evaluateWriteAttemptState({ githubRepo: "acme/widgets", issueNumber: 12, expectedRunId: "run-1", ...input })).toMatchObject(expected);
  });
});
