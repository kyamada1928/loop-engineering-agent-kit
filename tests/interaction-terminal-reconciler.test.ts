import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error script is ESM JavaScript; this test verifies runtime exports.
import { applyPendingInteractionReconciliation, classifyPendingInteractionTerminality } from "../scripts/terminal-state-reconciler/interaction-reconciler.mjs";
// @ts-expect-error script is ESM JavaScript; this test verifies runtime exports.
import { recoverWriteAheadReceipt } from "../scripts/terminal-state-reconciler/reconciler.mjs";

const HEAD = "0470e9adc4d87f675910cbf27f7ed511aa35c402";
const MERGE = "ba821913a08ba915f6bd4ccdd87010e03de14ccc";
const MERGED_AT = "2026-07-31T03:07:56.000Z";

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    repository: "kyamada1928/idea-foundry",
    issue: { number: 17, state: "OPEN", labels: [{ name: "agent:done" }] },
    pullRequest: {
      number: 18,
      repository: "kyamada1928/idea-foundry",
      state: "MERGED",
      headSha: HEAD,
      mergeSha: MERGE,
      mergedAt: MERGED_AT,
      linkedIssues: [{ number: 17, repository: "kyamada1928/idea-foundry" }],
    },
    interaction: {
      interactionId: `ri_${"a".repeat(64)}`,
      state: "pending",
      createdAt: "2026-07-31T02:42:43.591Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "idea-foundry",
      repoKey: "idea-foundry",
      issueNumber: 17,
      pullRequestNumber: 18,
      notificationEventType: "approval-needed",
      notificationDeliveryKey: "delivery-17",
      content: "preserve me",
    },
    dispatch: { state: "consumed", id: "dispatch-17" },
    ownership: { status: "NO_ACTIVE_OWNERSHIP", reasonCodes: ["NO_ACTIVE_CLAIM"] },
    activeRecovery: false,
    activeLock: false,
    activeHeartbeat: false,
    newerNonTerminalLifecycle: false,
    claimConsistency: { status: "CONSISTENT" },
    ...overrides,
  };
}

describe("pending interaction terminality", () => {
  it.each(["approval-needed", "pr-open"]) ("classifies historical %s interaction independently of claim state", (eventType) => {
    const result = classifyPendingInteractionTerminality(fixture({
      interaction: { ...fixture().interaction, notificationEventType: eventType },
      claimConsistency: { status: "AMBIGUOUS", reasonCode: "head-sha-mismatch" },
    }));
    expect(result).toMatchObject({ classification: "SAFE_TO_RECONCILE", reasonCode: "downstream_lifecycle_already_terminal" });
    expect(result.claimConsistency).toMatchObject({ status: "AMBIGUOUS" });
  });

  it("accepts canonical repository input while preserving legacy interaction identity", () => {
    expect(classifyPendingInteractionTerminality(fixture({ repository: "loop-engineering-product" }))).toMatchObject({ classification: "SAFE_TO_RECONCILE" });
  });

  it("returns already reconciled without proposing another mutation", () => {
    expect(classifyPendingInteractionTerminality(fixture({ interaction: { ...fixture().interaction, state: "reconciled" } }))).toMatchObject({ classification: "ALREADY_RECONCILED", reasonCode: "already-reconciled" });
  });

  it.each([
    ["open PR", { pullRequest: { ...fixture().pullRequest, state: "OPEN" } }],
    ["closed unmerged PR", { pullRequest: { ...fixture().pullRequest, state: "CLOSED" } }],
    ["missing PR", { pullRequest: null }],
    ["repository mismatch", { interaction: { ...fixture().interaction, repositoryName: "other" } }],
    ["issue mismatch", { interaction: { ...fixture().interaction, issueNumber: 19 } }],
    ["pending dispatch", { dispatch: { state: "pending", id: "dispatch-17" } }],
    ["active ownership", { ownership: { status: "ACTIVE_OWNERSHIP", reasonCodes: ["LIVE_LOCK"] } }],
    ["unknown ownership", { ownership: { status: "OWNERSHIP_UNKNOWN", reasonCodes: ["EVIDENCE_SOURCE_UNREADABLE"] } }],
    ["active recovery", { activeRecovery: true }],
    ["active lock", { activeLock: true }],
    ["fresh heartbeat", { activeHeartbeat: true }],
    ["newer nonterminal lifecycle", { newerNonTerminalLifecycle: true }],
    ["unknown interaction type", { interaction: { ...fixture().interaction, notificationEventType: "blocked" } }],
    ["missing merge evidence", { pullRequest: { ...fixture().pullRequest, mergeSha: null } }],
    ["interaction after merge", { interaction: { ...fixture().interaction, createdAt: "2026-08-01T00:00:00.000Z" } }],
    ["PR not linked to Issue", { pullRequest: { ...fixture().pullRequest, linkedIssues: [] } }],
  ])("fails closed for %s", (_name, overrides) => {
    expect(classifyPendingInteractionTerminality(fixture(overrides as Record<string, unknown>)).classification).not.toBe("SAFE_TO_RECONCILE");
  });

  it("requires exact PR binding when interaction carries a PR number", () => {
    expect(classifyPendingInteractionTerminality(fixture({ interaction: { ...fixture().interaction, pullRequestNumber: 99 } }))).toMatchObject({ classification: "AMBIGUOUS", reasonCode: "pull-request-number-mismatch" });
  });

  it("does not treat absent optional dispatch as evidence of a human response", () => {
    const result = classifyPendingInteractionTerminality(fixture({ dispatch: { state: "none-required" } }));
    expect(result.classification).toBe("SAFE_TO_RECONCILE");
    expect(result.humanResponseRecorded).toBe(false);
  });

  it("preserves the original interaction and writes a future-use audit receipt in a fixture root", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "interaction-reconciler-"));
    const artifactPath = path.join(stateRoot, "interaction.json");
    const original = { ...fixture().interaction, telegramMessageReference: { provider: "telegram", messageId: "335" } };
    fs.writeFileSync(artifactPath, JSON.stringify(original));
    const classification = classifyPendingInteractionTerminality(fixture({ artifact: { path: artifactPath, id: original.interactionId, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex") } }));
    const applied = applyPendingInteractionReconciliation({ stateRoot, classification, now: new Date("2026-10-04T00:00:00.000Z") });
    const next = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
    expect(applied.result).toBe("RECONCILED");
    expect(next).toMatchObject({ ...original, state: "reconciled", reconcileReason: "downstream_lifecycle_already_terminal" });
    expect(applied.receiptData).toMatchObject({ operation: "terminal_interaction_reconciliation", interaction_id: original.interactionId, claim_consistency: { status: "CONSISTENT" } });
    const interruptedReceipt = JSON.parse(fs.readFileSync(applied.receipt as string, "utf8"));
    fs.writeFileSync(applied.receipt as string, JSON.stringify({ ...interruptedReceipt, receipt_state: "write_ahead" }));
    expect(recoverWriteAheadReceipt({ receiptPath: applied.receipt as string, stateRoot })).toMatchObject({ result: "COMMITTED" });
    expect(JSON.parse(fs.readFileSync(applied.receipt as string, "utf8"))).toMatchObject({ receipt_state: "committed" });
  });

  it("refuses to overwrite a response completed after terminality classification", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "interaction-reconciler-race-"));
    const artifactPath = path.join(stateRoot, "interaction.json");
    const original = { ...fixture().interaction, telegramMessageReference: { provider: "telegram", messageId: "336" } };
    fs.writeFileSync(artifactPath, JSON.stringify(original));
    const observedSha256 = crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex");
    const classification = classifyPendingInteractionTerminality(fixture({ artifact: { path: artifactPath, id: original.interactionId, observedSha256 } }));
    fs.writeFileSync(artifactPath, JSON.stringify({ ...original, state: "consumed" }));
    expect(() => applyPendingInteractionReconciliation({ stateRoot, classification })).toThrow("changed after classification");
    expect(JSON.parse(fs.readFileSync(artifactPath, "utf8")).state).toBe("consumed");
  });
});
