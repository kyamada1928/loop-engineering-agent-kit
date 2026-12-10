import { describe, expect, it } from "vitest";
// @ts-expect-error script is ESM JavaScript; this test verifies runtime exports.
import { assessRepositoryRenameSafety } from "../scripts/rename-safety/assessment.mjs";

const terminalEvidence = {
  issue: { number: 17, state: "OPEN", labels: ["human:done"] },
  pullRequest: { number: 18, state: "MERGED", mergedAt: "2026-07-31T03:07:56.000Z" },
  workflow: { state: "pr-open" },
  ownership: { status: "NO_ACTIVE_OWNERSHIP" },
  claimConsistency: { status: "AMBIGUOUS", reason: "head-sha-mismatch" },
  artifacts: [
    { kind: "dispatch", state: "consumed" },
  ],
  replay: { status: "NO_REPLAY_PATH" },
  legacyLookup: { supported: true },
};

describe("repository rename safety assessment", () => {
  it("treats pr-open as workflow state, not runtime ownership", () => {
    expect(assessRepositoryRenameSafety(terminalEvidence)).toMatchObject({
      workflow: { state: "pr-open" },
      runtimeOwnership: { status: "NO_ACTIVE_OWNERSHIP" },
      claimConsistency: { status: "AMBIGUOUS" },
      renameSafety: { status: "NON_BLOCKING_LEGACY_STATE" },
    });
  });

  it("fails closed for active ownership, pending artifacts, or replay risk", () => {
    for (const override of [
      { ownership: { status: "ACTIVE_OWNERSHIP" } },
      { artifacts: [{ kind: "dispatch", state: "pending" }] },
      { replay: { status: "REPLAY_CAPABLE" } },
      { legacyLookup: { supported: false } },
      { pullRequest: { number: 18, state: "OPEN" } },
    ]) {
      expect(assessRepositoryRenameSafety({ ...terminalEvidence, ...override }).renameSafety.status).not.toBe("NON_BLOCKING_LEGACY_STATE");
    }
  });

  it("keeps unknown required evidence blocking", () => {
    expect(assessRepositoryRenameSafety({
      ...terminalEvidence,
      ownership: { status: "OWNERSHIP_UNKNOWN" },
    }).renameSafety.status).toBe("UNKNOWN_BLOCKER");
  });
});
