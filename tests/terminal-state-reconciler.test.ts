import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error scripts are ESM JavaScript; this test verifies runtime exports.
import { applyTerminalStateReconciliation, classifyTerminalState, recoverWriteAheadReceipt } from "../scripts/terminal-state-reconciler/reconciler.mjs";
// @ts-expect-error scripts are ESM JavaScript; this test verifies runtime exports.
import { assertInteractionMetadata } from "../scripts/telegram-response/state.mjs";
// @ts-expect-error script is ESM JavaScript; this test verifies runtime exports.
import { discoverCandidates, parseArgs, runDryRun } from "../scripts/terminal-state-reconciler.mjs";

const HEAD = "0470e9adc4d87f675910cbf27f7ed511aa35c402";
const MERGE = "ba821913a08ba915f6bd4ccdd87010e03de14ccc";
const TERMINAL_AT = "2026-07-30T08:55:17.000Z";
const LEGACY_DISPATCH = { kind: "dispatch", id: "legacy-dispatch", repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4, serializedState: "MISSING", effectiveStateBefore: "pending", state: "pending", createdAt: "2026-07-30T07:03:05.000Z" };

function issue() {
  return { number: 4, state: "OPEN", labels: [{ name: "agent:done" }] };
}

function evidence(overrides: Record<string, unknown> = {}) {
  return {
    repository: "kyamada1928/idea-foundry",
    issue: issue(),
    pullRequest: {
      number: 6,
      repository: "kyamada1928/idea-foundry",
      state: "MERGED",
      headSha: HEAD,
      mergeSha: MERGE,
      mergedAt: TERMINAL_AT,
      linkedIssues: [{ number: 4, repository: "kyamada1928/idea-foundry" }],
    },
    writeClaim: {
      repositoryOwner: "kyamada1928",
      repositoryName: "idea-foundry",
      issueNumber: 4,
      state: "merged",
      pullRequestNumber: 6,
      commitSha: HEAD,
      mergedCommitSha: MERGE,
    },
    ownership: { activeProcess: false, activeLock: false, activeRecovery: false, activeWrite: false, activeDispatch: false, liveHeartbeat: false },
    artifacts: [
      { kind: "dispatch", id: "dispatch-1", state: "pending", createdAt: "2026-07-30T07:03:05.000Z" },
      { kind: "interaction", id: "interaction-1", state: "pending", createdAt: "2026-07-30T08:54:30.000Z" },
    ],
    ...overrides,
  };
}

function classifyForApply(stateRoot: string, artifacts: Record<string, unknown>[]) {
  const claimPath = path.join(stateRoot, "write-claims", "kyamada1928--idea-foundry", "issue-4", "claim.json");
  fs.mkdirSync(path.dirname(claimPath), { recursive: true });
  const bytes = Buffer.from(JSON.stringify(evidence().writeClaim));
  fs.writeFileSync(claimPath, bytes);
  const normalizedArtifacts: Array<Record<string, unknown>> = artifacts.map((artifact) => ({ repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4, ...artifact }));
  const dispatch = normalizedArtifacts.find((artifact) => artifact.kind === "dispatch");
  const dispatchDirectory = dispatch?.path ? path.dirname(String(dispatch.path)) : null;
  const dispatchSnapshot = dispatchDirectory
    ? {
      directories: [dispatchDirectory],
      entries: fs.readdirSync(dispatchDirectory).filter((name) => name.endsWith(".json")).sort().map((name) => {
      const file = path.join(dispatchDirectory, name);
      return { path: file, sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
      }),
    }
    : { directories: [], entries: [] };
  return classifyTerminalState(evidence({ artifacts: normalizedArtifacts, dispatchSnapshot, writeClaimSnapshot: { path: claimPath, sha256: crypto.createHash("sha256").update(bytes).digest("hex") } }));
}

describe("terminal state reconciler", () => {
  it("disables batch apply and requires a single artifact ID", () => {
    expect(() => parseArgs(["--repo", "idea-foundry", "--all", "--apply", "--artifact-id", "x", "--state-root", "/tmp/state"])).toThrow("batch apply is disabled");
    expect(() => parseArgs(["--repo", "idea-foundry", "--issue", "4", "--apply", "--state-root", "/tmp/state"])).toThrow("one --artifact-id");
    expect(parseArgs(["--repo", "idea-foundry", "--issue", "4", "--apply", "--artifact-id", "x", "--state-root", "/tmp/state"]).artifactId).toBe("x");
  });
  it("classifies Issue 4 evidence as safe to reconcile", () => {
    expect(classifyTerminalState(evidence())).toMatchObject({ classification: "SAFE_TO_RECONCILE", issueNumber: 4 });
  });

  it("accepts canonical Product identity for legacy evidence", () => {
    expect(classifyTerminalState(evidence({ repository: "kyamada1928/loop-engineering-product" }))).toMatchObject({ classification: "SAFE_TO_RECONCILE" });
  });

  it.each([
    ["unmerged PR", { pullRequest: { ...evidence().pullRequest, state: "OPEN" } }],
    ["head mismatch", { pullRequest: { ...evidence().pullRequest, headSha: "a".repeat(40) } }],
    ["merge mismatch", { writeClaim: { ...evidence().writeClaim, mergedCommitSha: "b".repeat(40) } }],
    ["PR number mismatch", { writeClaim: { ...evidence().writeClaim, pullRequestNumber: 7 } }],
    ["issue mismatch", { writeClaim: { ...evidence().writeClaim, issueNumber: 5 } }],
    ["repository mismatch", { writeClaim: { ...evidence().writeClaim, repositoryName: "other" } }],
    ["non-terminal claim", { writeClaim: { ...evidence().writeClaim, state: "pr-open" } }],
    ["active ownership", { ownership: { activeProcess: true } }],
    ["missing evidence", { pullRequest: null }],
    ["newer pending", { artifacts: [{ kind: "dispatch", id: "new", state: "pending", createdAt: "2026-07-30T09:00:00.000Z" }] }],
    ["unknown identity", { repository: "unknown/repository" }],
  ])("fails closed for %s", (_name, overrides) => {
    expect(classifyTerminalState(evidence(overrides as Record<string, unknown>)).classification).not.toBe("SAFE_TO_RECONCILE");
  });

  it("returns already reconciled when no pending artifact remains", () => {
    expect(classifyTerminalState(evidence({ artifacts: [{ kind: "dispatch", id: "done", state: "reconciled", createdAt: "2026-07-30T07:03:05.000Z" }] }))).toMatchObject({ classification: "ALREADY_RECONCILED" });
  });

  it("fails closed for an unknown artifact state", () => {
    expect(classifyTerminalState(evidence({ artifacts: [{ kind: "dispatch", id: "unknown", state: "mystery", createdAt: "2026-07-30T07:03:05.000Z" }] }))).toMatchObject({ classification: "INSUFFICIENT_EVIDENCE", reasonCode: "unknown-artifact-state" });
  });

  it("discovers a legacy state-missing dispatch as pending with serialized absence preserved", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-legacy-"));
    const dispatchDir = path.join(stateRoot, "dispatch-requests", "kyamada1928--idea-foundry", "issue-4");
    fs.mkdirSync(dispatchDir, { recursive: true });
    const dispatchPath = path.join(dispatchDir, "legacy-dispatch.json");
    fs.writeFileSync(dispatchPath, JSON.stringify({ schemaVersion: 1, repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4, createdAt: "2026-07-30T07:03:05.000Z" }));
    const [artifact] = discoverCandidates({ stateRoot, repo: "idea-foundry", issue: 4 });
    expect(artifact).toMatchObject({ serializedState: "MISSING", state: "pending", path: dispatchPath });
    expect(artifact.observedSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(classifyTerminalState(evidence({ artifacts: [{ ...LEGACY_DISPATCH, ...artifact, repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4 }] }))).toMatchObject({
      classification: "SAFE_TO_RECONCILE",
      artifacts: [expect.objectContaining({ serializedState: "MISSING", state: "pending" })],
    });
  });

  it("discovers both Product namespaces identically through legacy and canonical aliases", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-alias-namespaces-"));
    const namespaces: Array<[string, string]> = [["kyamada1928--idea-foundry", "idea-foundry"], ["kyamada1928--loop-engineering-product", "loop-engineering-product"]];
    for (const [namespace, repositoryName] of namespaces) {
      const directory = path.join(stateRoot, "dispatch-requests", namespace, "issue-4");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, `${namespace}.json`), JSON.stringify({ schemaVersion: 1, state: "pending", repositoryOwner: "kyamada1928", repositoryName, issueNumber: 4, createdAt: "2026-07-30T07:03:05.000Z" }));
    }
    const legacy = (discoverCandidates({ stateRoot, repo: "idea-foundry", issue: 4 }) as Array<{ path: string }>).map((artifact) => artifact.path).sort();
    const canonical = (discoverCandidates({ stateRoot, repo: "loop-engineering-product", issue: 4 }) as Array<{ path: string }>).map((artifact) => artifact.path).sort();
    expect(legacy).toHaveLength(2);
    expect(canonical).toEqual(legacy);
  });

  it.each([
    ["PR open", { pullRequest: { ...evidence().pullRequest, state: "OPEN" } }],
    ["PR absent", { pullRequest: null }],
    ["head SHA mismatch", { pullRequest: { ...evidence().pullRequest, headSha: "a".repeat(40) } }],
    ["merge SHA mismatch", { pullRequest: { ...evidence().pullRequest, mergeSha: "b".repeat(40) } }],
    ["nonterminal write claim", { writeClaim: { ...evidence().writeClaim, state: "pr-open" } }],
    ["active ownership", { ownership: { activeProcess: true } }],
    ["active recovery", { ownership: { activeRecovery: true } }],
    ["newer dispatch", { artifacts: [LEGACY_DISPATCH, { ...LEGACY_DISPATCH, id: "newer", createdAt: "2026-07-30T09:00:00.000Z" }] }],
    ["repository mismatch", { artifacts: [{ ...LEGACY_DISPATCH, repositoryName: "other" }] }],
    ["Issue mismatch", { artifacts: [{ ...LEGACY_DISPATCH, issueNumber: 5 }] }],
    ["pending interaction", { artifacts: [LEGACY_DISPATCH, { kind: "interaction", id: "callback", state: "pending", createdAt: "2026-07-30T08:00:00.000Z" }] }],
    ["unlinked PR", { pullRequest: { ...evidence().pullRequest, linkedIssues: [] } }],
    ["null state with incomplete SHA evidence", { artifacts: [{ ...LEGACY_DISPATCH, serializedState: null }], writeClaim: { ...evidence().writeClaim, mergedCommitSha: undefined } }],
  ])("does not reconcile a legacy missing-state dispatch with %s", (_name, overrides) => {
    const result = classifyTerminalState(evidence({ artifacts: [LEGACY_DISPATCH], ...overrides }));
    expect(result.classification).not.toBe("SAFE_TO_RECONCILE");
  });

  it("requires one-artifact-at-a-time apply while preserving content and writing receipts", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-"));
    const dispatchPath = path.join(stateRoot, "dispatch.json");
    const interactionPath = path.join(stateRoot, "interaction.json");
    fs.writeFileSync(dispatchPath, JSON.stringify({ schemaVersion: 1, state: "pending", issueNumber: 4, custom: "keep" }));
    fs.writeFileSync(interactionPath, JSON.stringify({
      schemaVersion: 1,
      interactionId: `ri_${"a".repeat(64)}`,
      createdAt: "2026-07-30T08:54:30.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "idea-foundry",
      repoKey: "idea-foundry",
      issueNumber: 4,
      notificationEventType: "pr-open",
      notificationDeliveryKey: "delivery-4",
      telegramMessageReference: { provider: "telegram", messageId: "314" },
      state: "pending",
    }));
    const classification = classifyForApply(stateRoot, [
      { kind: "dispatch", id: "dispatch-1", path: dispatchPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: "2026-07-30T07:03:05.000Z", observedSha256: crypto.createHash("sha256").update(fs.readFileSync(dispatchPath)).digest("hex") },
      { kind: "interaction", id: "interaction-1", path: interactionPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: "2026-07-30T08:54:30.000Z", observedSha256: crypto.createHash("sha256").update(fs.readFileSync(interactionPath)).digest("hex") },
    ]);
    expect(() => applyTerminalStateReconciliation({ stateRoot, classification, now: new Date("2026-10-04T00:00:00.000Z") })).toThrow("one artifact");
    const dispatchApplied = applyTerminalStateReconciliation({ stateRoot, classification: { ...classification, artifactId: "dispatch-1" }, now: new Date("2026-10-04T00:00:00.000Z") });
    const freshInteractionClassification = classifyForApply(stateRoot, [
      { kind: "dispatch", id: "dispatch-1", path: dispatchPath, state: "reconciled", effectiveStateBefore: "reconciled", serializedState: "reconciled", createdAt: "2026-07-30T07:03:05.000Z", observedSha256: crypto.createHash("sha256").update(fs.readFileSync(dispatchPath)).digest("hex") },
      { kind: "interaction", id: "interaction-1", path: interactionPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: "2026-07-30T08:54:30.000Z", observedSha256: crypto.createHash("sha256").update(fs.readFileSync(interactionPath)).digest("hex") },
    ]);
    const interactionApplied = applyTerminalStateReconciliation({ stateRoot, classification: { ...freshInteractionClassification, artifactId: "interaction-1" }, now: new Date("2026-10-04T00:00:01.000Z") });
    expect(dispatchApplied.result).toBe("RECONCILED");
    expect(interactionApplied.result).toBe("RECONCILED");
    expect(JSON.parse(fs.readFileSync(dispatchPath, "utf8"))).toMatchObject({ state: "reconciled", custom: "keep" });
    expect(assertInteractionMetadata(JSON.parse(fs.readFileSync(interactionPath, "utf8")))).toMatchObject({ state: "reconciled", createdAt: "2026-07-30T08:54:30.000Z" });
    expect(dispatchApplied.receipt).toBeTruthy();
    expect(interactionApplied.receipt).toBeTruthy();
    expect(fs.existsSync(dispatchApplied.receipt as string)).toBe(true);
    expect(fs.existsSync(interactionApplied.receipt as string)).toBe(true);
  });

  it("refuses apply when an artifact changes after dry-run classification", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-stale-"));
    const artifactPath = path.join(stateRoot, "dispatch.json");
    fs.writeFileSync(artifactPath, JSON.stringify({ schemaVersion: 1, state: "pending", issueNumber: 4 }));
    const artifact = { kind: "dispatch", id: "dispatch-1", path: artifactPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: "2026-07-30T07:03:05.000Z", observedSha256: crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex") };
    const classification = classifyForApply(stateRoot, [artifact]);
    fs.writeFileSync(artifactPath, JSON.stringify({ schemaVersion: 1, state: "processing", issueNumber: 4 }));
    expect(() => applyTerminalStateReconciliation({ stateRoot, classification })).toThrow("Artifact changed after classification");
    expect(JSON.parse(fs.readFileSync(artifactPath, "utf8")).state).toBe("processing");
  });

  it("refuses apply when the write-claim snapshot changes after fresh classification", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-stale-claim-"));
    const artifactPath = path.join(stateRoot, "dispatch.json");
    fs.writeFileSync(artifactPath, JSON.stringify({ schemaVersion: 1, state: "pending", issueNumber: 4, repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", createdAt: "2026-07-30T07:03:05.000Z" }));
    const artifact = { kind: "dispatch", id: "dispatch-1", path: artifactPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: "2026-07-30T07:03:05.000Z", observedSha256: crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex") };
    const classification = classifyForApply(stateRoot, [artifact]);
    fs.appendFileSync(classification.writeClaimSnapshot.path, " ");
    expect(() => applyTerminalStateReconciliation({ stateRoot, classification })).toThrow("Write claim changed after classification");
    expect(JSON.parse(fs.readFileSync(artifactPath, "utf8")).state).toBe("pending");
  });

  it("refuses apply when another dispatch artifact appears after discovery", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-membership-race-"));
    const artifactPath = path.join(stateRoot, "dispatch.json");
    fs.writeFileSync(artifactPath, JSON.stringify({ schemaVersion: 1, state: "pending", issueNumber: 4, repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", createdAt: "2026-07-30T07:03:05.000Z" }));
    const artifact = { kind: "dispatch", id: "dispatch-1", path: artifactPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: "2026-07-30T07:03:05.000Z", observedSha256: crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex") };
    const classification = classifyForApply(stateRoot, [artifact]);
    fs.writeFileSync(path.join(stateRoot, "late-dispatch.json"), JSON.stringify({ state: "pending", issueNumber: 4 }));
    expect(() => applyTerminalStateReconciliation({ stateRoot, classification: { ...classification, artifactId: artifact.id } })).toThrow("membership changed");
    expect(JSON.parse(fs.readFileSync(artifactPath, "utf8")).state).toBe("pending");
  });

  it("refuses to overwrite an interaction changed to consumed after dry-run", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-interaction-race-"));
    const artifactPath = path.join(stateRoot, "interaction.json");
    const original = { schemaVersion: 1, interactionId: `ri_${"c".repeat(64)}`, createdAt: "2026-07-30T08:54:30.000Z", repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4, notificationEventType: "pr-open", notificationDeliveryKey: "delivery", telegramMessageReference: { provider: "telegram", messageId: "1" }, state: "pending" };
    fs.writeFileSync(artifactPath, JSON.stringify(original));
    const artifact = { kind: "interaction", id: original.interactionId, path: artifactPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: original.createdAt, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex") };
    const classification = classifyForApply(stateRoot, [artifact]);
    fs.writeFileSync(artifactPath, JSON.stringify({ ...original, state: "consumed" }));
    expect(() => applyTerminalStateReconciliation({ stateRoot, classification })).toThrow("changed after classification");
    expect(JSON.parse(fs.readFileSync(artifactPath, "utf8")).state).toBe("consumed");
  });

  it("writes a durable write-ahead receipt before the artifact and leaves state unchanged if receipt creation fails", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-receipt-order-"));
    const artifactPath = path.join(stateRoot, "dispatch.json");
    const original = { schemaVersion: 1, state: "pending", issueNumber: 4, repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", createdAt: "2026-07-30T07:03:05.000Z" };
    fs.writeFileSync(artifactPath, JSON.stringify(original));
    const artifact = { kind: "dispatch", id: "receipt-order", path: artifactPath, state: "pending", effectiveStateBefore: "pending", serializedState: "pending", createdAt: original.createdAt, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex") };
    const classification = classifyForApply(stateRoot, [artifact]);
    const result = applyTerminalStateReconciliation({ stateRoot, classification });
    expect(result.result).toBe("RECONCILED");
    expect(result.receiptState).toBe("committed");
    expect(result.receipt).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(artifactPath, "utf8")).state).toBe("reconciled");
    expect(JSON.parse(fs.readFileSync(result.receipt as string, "utf8"))).toMatchObject({ receipt_state: "committed", before_hashes: [{ sha256: artifact.observedSha256 }] });

    const failedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-receipt-create-failure-"));
    const failedArtifactPath = path.join(failedRoot, "dispatch.json");
    fs.writeFileSync(failedArtifactPath, JSON.stringify(original));
    const failedArtifact = { ...artifact, path: failedArtifactPath, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(failedArtifactPath)).digest("hex") };
    const failedClassification = classifyForApply(failedRoot, [failedArtifact]);
    expect(() => applyTerminalStateReconciliation({ stateRoot: failedRoot, classification: failedClassification, receiptWriter: () => { throw new Error("simulated receipt creation failure"); } })).toThrow("receipt creation failure");
    expect(JSON.parse(fs.readFileSync(failedArtifactPath, "utf8")).state).toBe("pending");
  });

  it("recovers a durable write-ahead receipt from exact artifact hashes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-receipt-recovery-"));
    const artifactPath = path.join(root, "dispatch.json");
    const before = Buffer.from(JSON.stringify({ state: "pending" }));
    const after = Buffer.from(JSON.stringify({ state: "reconciled" }));
    fs.writeFileSync(artifactPath, after);
    const receiptDir = path.join(root, "recovery-ledger", "terminal-state-reconciliation");
    fs.mkdirSync(receiptDir, { recursive: true });
    const receiptPath = path.join(receiptDir, "receipt.json");
    fs.writeFileSync(receiptPath, JSON.stringify({
      operation: "terminal_state_reconciliation",
      receipt_state: "write_ahead",
      artifacts: [{ path: artifactPath }],
      before_hashes: [{ path: artifactPath, sha256: crypto.createHash("sha256").update(before).digest("hex") }],
      after_hashes: [{ path: artifactPath, sha256: crypto.createHash("sha256").update(after).digest("hex") }],
    }));
    expect(recoverWriteAheadReceipt({ receiptPath, stateRoot: root, now: new Date("2026-10-05T00:00:00.000Z") })).toMatchObject({ result: "COMMITTED" });
    expect(JSON.parse(fs.readFileSync(receiptPath, "utf8"))).toMatchObject({ receipt_state: "committed" });

    fs.writeFileSync(receiptPath, JSON.stringify({
      operation: "terminal_state_reconciliation",
      receipt_state: "write_ahead",
      artifacts: [{ path: artifactPath }],
      before_hashes: [{ path: artifactPath, sha256: crypto.createHash("sha256").update(before).digest("hex") }],
      after_hashes: [{ path: artifactPath, sha256: crypto.createHash("sha256").update(Buffer.from("other")).digest("hex") }],
    }));
    expect(recoverWriteAheadReceipt({ receiptPath, stateRoot: root })).toMatchObject({ result: "INDETERMINATE" });
  });

  it("applies a legacy state-missing dispatch one artifact at a time and receipts absence", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-legacy-apply-"));
    const firstPath = path.join(stateRoot, "first.json");
    const secondPath = path.join(stateRoot, "second.json");
    const original = { schemaVersion: 1, repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4, createdAt: "2026-07-30T07:03:05.000Z", source: "telegram-action" };
    fs.writeFileSync(firstPath, JSON.stringify(original));
    fs.writeFileSync(secondPath, JSON.stringify({ ...original, createdAt: "2026-07-30T08:00:00.000Z" }));
    const artifacts = [
      { ...LEGACY_DISPATCH, id: "first", path: firstPath, observedSha256: "", source: "telegram-action" },
      { ...LEGACY_DISPATCH, id: "second", path: secondPath, observedSha256: "", createdAt: "2026-07-30T08:00:00.000Z", source: "telegram-action" },
    ].map((artifact) => ({ ...artifact, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(artifact.path)).digest("hex") }));
    const classification = classifyForApply(stateRoot, artifacts);
    expect(classification.classification).toBe("SAFE_TO_RECONCILE");
    const applied = applyTerminalStateReconciliation({ stateRoot, classification: { ...classification, artifactId: "first" }, now: new Date("2026-10-04T00:00:00.000Z") });
    expect(applied.result).toBe("RECONCILED");
    const firstAfter = JSON.parse(fs.readFileSync(firstPath, "utf8"));
    const secondAfter = JSON.parse(fs.readFileSync(secondPath, "utf8"));
    expect(firstAfter).toMatchObject({ ...original, state: "reconciled", terminalReason: "downstream_lifecycle_already_completed" });
    expect(Object.hasOwn(original, "state")).toBe(false);
    expect(Object.hasOwn(secondAfter, "state")).toBe(false);
    expect(applied.receiptData?.artifacts[0]).toMatchObject({ serialized_state_before: "MISSING", effective_state_before: "pending", state_after: "reconciled" });
  });

  it("discovers legacy namespace artifacts through the canonical alias without mutating them", () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-reconciler-scan-"));
    const dispatchDir = path.join(stateRoot, "dispatch-requests", "kyamada1928--idea-foundry", "issue-4");
    fs.mkdirSync(dispatchDir, { recursive: true });
    fs.writeFileSync(path.join(dispatchDir, "dispatch.json"), JSON.stringify({ schemaVersion: 1, state: "pending", repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4, createdAt: "2026-07-30T07:03:05.000Z" }));
    expect(discoverCandidates({ stateRoot, repo: "loop-engineering-product", issue: 4 })).toHaveLength(1);
    const rows = runDryRun({
      stateRoot,
      repo: "loop-engineering-product",
      issue: 4,
      github: () => ({ issue: issue(), pullRequest: evidence().pullRequest }),
    });
    expect(rows[0]).toMatchObject({ classification: "INSUFFICIENT_EVIDENCE", reasonCode: "repository-identity-mismatch" });
    expect(JSON.parse(fs.readFileSync(path.join(dispatchDir, "dispatch.json"), "utf8")).state).toBe("pending");
  });
});
