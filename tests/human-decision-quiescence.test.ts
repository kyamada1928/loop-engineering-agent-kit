import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-quiescence-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fs.mkdir(stateRoot);
  return stateRoot;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function writeEvent(overrides: Record<string, unknown> = {}) {
  return {
    repoKey: "bookshelf",
    githubRepo: "kyamada1928/BookShelf",
    repositoryName: "BookShelf",
    issueNumber: 55,
    eventType: "approval-needed",
    claimRunId: "read-55",
    approvalContextDigest: "ctx-55",
    message: "Write approval",
    ...overrides,
  };
}

function mergeEvent(overrides: Record<string, unknown> = {}) {
  return {
    repoKey: "bookshelf",
    githubRepo: "kyamada1928/BookShelf",
    repositoryName: "BookShelf",
    issueNumber: 55,
    eventType: "pr-open",
    claimRunId: "write-55",
    pullRequestNumber: 99,
    expectedHeadSha: "abc123",
    approvalContextDigest: "ctx-pr",
    message: "Merge approval",
    ...overrides,
  };
}

type TelegramButton = { label: string; value?: string; url?: string };
type TelegramPresentation = { blocks?: Array<{ buttons?: TelegramButton[] }> };

describe("Human decision quiescence", () => {
  it("adds DEFER button on write and merge cards without leaking identity into callback data", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { buildTelegramActionCard } = await import("../scripts/telegram-actions/cards.mjs");
    const write = buildTelegramActionCard({
      event: writeEvent(),
      tokens: { approve: "tokApprove1", decline: "tokDecline1", answer: "tokAnswer1", defer: "tokDefer01" },
      issueUrl: "https://github.com/kyamada1928/BookShelf/issues/55",
    });
    const labels = write.blocks[0].buttons.map((b: { label: string }) => b.label);
    expect(labels).toContain("⏸ 保留");
    expect(labels).toContain("承認して実行");
    expect(labels).toContain("今回は見送る");
    const values = write.blocks[0].buttons.map((b: { value?: string }) => b.value).filter(Boolean).join("\n");
    expect(values).toContain("ak:tokDefer01");
    expect(values).not.toMatch(/BookShelf|issue-?55|defer|approve/u);

    const merge = buildTelegramActionCard({
      event: { ...mergeEvent(), pullRequestNumber: 99 },
      tokens: { merge: "tokMerge01", defer: "tokDeferM1" },
      prUrl: "https://github.com/kyamada1928/BookShelf/pull/99",
    });
    expect(merge.blocks[0].buttons.map((b: { label: string }) => b.label)).toEqual([
      "PRを確認",
      "レビュー済み・マージ",
      "⏸ 保留",
    ]);
  });

  it("Write APPROVE / DECLINE semantics remain unchanged", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const labels = ["agent:analyzed"];
    const transitions: string[] = [];
    const github = {
      getIssue: async () => ({ number: 55, state: "OPEN", labels, body: "x" }),
      readOnlyClaim: async () => ({ state: "analyzed", approvalContextDigest: "ctx-55" }),
      writeClaimExists: async () => false,
      transitionLabels: async ({ remove, add }: { remove: string; add: string }) => {
        transitions.push(`${remove}->${add}`);
        labels.splice(labels.indexOf(remove), 1, add);
      },
      listComments: async () => [],
      createComment: async () => ({ id: 1 }),
    };
    const approve = createActionInteraction({
      stateRoot,
      event: writeEvent(),
      telegramMessageReference: { provider: "telegram", messageId: "719" },
      allowedActions: ["approve"],
    });
    const approved = await processTelegramActionCallback({
      stateRoot,
      github,
      trustedSenderIds: ["1"],
      callback: { data: `ak:${approve.token}`, action: "approve", senderId: "1" },
    });
    expect(approved.result).toBe("approved");
    expect(transitions).toContain("agent:analyzed->agent:write-approved");

    const stateRoot2 = await tempState();
    const labels2 = ["agent:analyzed"];
    const github2 = {
      getIssue: async () => ({ number: 55, state: "OPEN", labels: labels2, body: "x" }),
      readOnlyClaim: async () => ({ state: "analyzed", approvalContextDigest: "ctx-55" }),
      writeClaimExists: async () => false,
      transitionLabels: async ({ remove, add }: { remove: string; add: string }) => {
        labels2.splice(labels2.indexOf(remove), 1, add);
      },
      listComments: async () => [],
      createComment: async () => ({ id: 1 }),
    };
    const decline = createActionInteraction({
      stateRoot: stateRoot2,
      event: writeEvent(),
      telegramMessageReference: { provider: "telegram", messageId: "719" },
      allowedActions: ["decline"],
    });
    const declined = await processTelegramActionCallback({
      stateRoot: stateRoot2,
      github: github2,
      trustedSenderIds: ["1"],
      callback: { data: `ak:${decline.token}`, action: "decline", senderId: "1" },
    });
    expect(declined.result).toBe("declined");
    expect(labels2).toContain("agent:blocked");
  });

  it("Write DEFER creates no write claim, no Codex dispatch, preserves analysis, clears sibling pending", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback, readActionInteractions } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const labels = ["agent:analyzed"];
    const transitions: string[] = [];
    const github = {
      getIssue: async () => ({ number: 55, state: "OPEN", labels, body: "x" }),
      readOnlyClaim: async () => ({ state: "analyzed", approvalContextDigest: "ctx-55" }),
      writeClaimExists: async () => false,
      transitionLabels: async ({ remove, add }: { remove: string; add: string }) => {
        transitions.push(`${remove}->${add}`);
      },
      listComments: async () => [],
      createComment: async () => ({ id: 1 }),
      updateTelegramMessage: async () => true,
    };
    const approve = createActionInteraction({
      stateRoot,
      event: writeEvent(),
      telegramMessageReference: { provider: "telegram", messageId: "719" },
      allowedActions: ["approve"],
    });
    const defer = createActionInteraction({
      stateRoot,
      event: writeEvent(),
      telegramMessageReference: { provider: "telegram", messageId: "719" },
      allowedActions: ["defer"],
    });
    const result = await processTelegramActionCallback({
      stateRoot,
      github,
      trustedSenderIds: ["1"],
      callback: { data: `ak:${defer.token}`, action: "defer", senderId: "1" },
    });
    expect(result.result).toBe("deferred");
    expect(result.dispatchRequested).toBe(false);
    expect(result.canonicalMutationAttempted).toBe(false);
    expect(transitions).toEqual([]);
    expect(labels).toEqual(["agent:analyzed"]);
    const interactions = readActionInteractions(stateRoot);
    const deferred = interactions.find((item: { interactionId: string }) => item.interactionId === defer.interactionId);
    expect(deferred.state).toBe("deferred");
    expect(deferred.deferredBinding.approvalContextDigest).toBe("ctx-55");
    const approveAfter = interactions.find((item: { interactionId: string }) => item.interactionId === approve.interactionId);
    expect(approveAfter.state).toBe("superseded");
    const again = await processTelegramActionCallback({
      stateRoot,
      github,
      trustedSenderIds: ["1"],
      callback: { data: `ak:${defer.token}`, action: "defer", senderId: "1" },
    });
    expect(again.result).toBe("already-deferred");
    expect(again.deduplicated).toBe(true);
  });

  it("deferred Write redelivery eligibility preserves analysis fingerprint rules", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { redeliveryEligibility, previewWriteDefer, classifyHumanDecision } = await import("../scripts/telegram-actions/quiescence.mjs");
    const deferred = {
      state: "deferred",
      notificationEventType: "approval-needed",
      allowedActions: ["defer"],
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 55,
      approvalContextDigest: "ctx-55",
    };
    expect(
      redeliveryEligibility(deferred, {
        issue: { state: "OPEN", labels: ["agent:analyzed"] },
        readOnlyClaim: { state: "analyzed", approvalContextDigest: "ctx-55" },
        writeClaimExists: false,
      }).eligible,
    ).toBe(true);
    expect(
      redeliveryEligibility(deferred, {
        issue: { state: "OPEN", labels: ["agent:analyzed"] },
        readOnlyClaim: { state: "analyzed", approvalContextDigest: "ctx-CHANGED" },
        writeClaimExists: false,
      }).eligible,
    ).toBe(false);

    const livePending = {
      state: "pending",
      notificationEventType: "approval-needed",
      allowedActions: ["approve"],
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 55,
      approvalContextDigest: "ctx-55",
    };
    const preview = previewWriteDefer(livePending, {
      issue: { state: "OPEN", labels: ["agent:analyzed"] },
      readOnlyClaim: { state: "analyzed", approvalContextDigest: "ctx-55" },
      writeClaimExists: false,
    });
    expect(preview.applicable).toBe(true);
    expect(preview.expected.writeClaim).toBe("none");
    expect(preview.expected.issueLabelsUnchanged).toBe(true);
    expect(classifyHumanDecision(livePending, {
      issue: { state: "OPEN", labels: ["agent:analyzed"] },
      readOnlyClaim: { state: "analyzed", approvalContextDigest: "ctx-55" },
      writeClaimExists: false,
    }).classification).toBe("LIVE");
  });

  it("Merge APPROVE path unchanged and Merge DEFER parks without merging", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createMergeInteraction, processTelegramActionCallback, readActionInteractions } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    let merged = false;
    const github = {
      getIssue: async () => ({ number: 55, state: "OPEN", labels: ["agent:pr-open"], body: "x" }),
      getPullRequest: async () => ({
        number: 99,
        state: "OPEN",
        isDraft: false,
        headRefOid: "abc123",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        requiredChecksStatus: "PASS",
      }),
      commitExists: async () => true,
      mergePullRequest: async () => {
        merged = true;
        return { merged: true, sha: "deadbeef" };
      },
      ensureAgentDoneLabel: async () => {},
      transitionLabels: async () => {},
      listComments: async () => [],
      createComment: async () => ({ id: 1 }),
      updateTelegramMessage: async () => true,
    };
    const defer = createMergeInteraction({
      stateRoot,
      event: mergeEvent(),
      telegramMessageReference: { provider: "telegram", messageId: "800" },
      allowedActions: ["defer"],
    });
    const mergeTok = createMergeInteraction({
      stateRoot,
      event: mergeEvent(),
      telegramMessageReference: { provider: "telegram", messageId: "800" },
      allowedActions: ["merge"],
    });
    const deferred = await processTelegramActionCallback({
      stateRoot,
      github,
      trustedSenderIds: ["1"],
      callback: { data: `ak:${defer.token}`, action: "defer", senderId: "1" },
    });
    expect(deferred.result).toBe("deferred");
    expect(merged).toBe(false);
    const interactions = readActionInteractions(stateRoot);
    expect(interactions.find((i: { interactionId: string }) => i.interactionId === defer.interactionId).state).toBe("deferred");
    expect(interactions.find((i: { interactionId: string }) => i.interactionId === mergeTok.interactionId).state).toBe("superseded");

    // changed HEAD invalidates deferred merge redelivery
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { redeliveryEligibility } = await import("../scripts/telegram-actions/quiescence.mjs");
    const deferredIx = interactions.find((i: { interactionId: string }) => i.interactionId === defer.interactionId);
    expect(
      redeliveryEligibility(deferredIx, { pullRequest: { state: "OPEN", headRefOid: "abc123" } }).eligible,
    ).toBe(true);
    expect(
      redeliveryEligibility(deferredIx, { pullRequest: { state: "OPEN", headRefOid: "CHANGED" } }).eligible,
    ).toBe(false);
  });

  it("stale merged PR and completed Issue Write decisions reconcile idempotently; ambiguous fails closed", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { reconcileStaleHumanDecisions, classifyHumanDecision } = await import("../scripts/telegram-actions/quiescence.mjs");
    const written: unknown[] = [];
    const mergePending = {
      interactionId: "mi_1",
      tokenDigest: "a".repeat(64),
      state: "pending",
      allowedActions: ["merge"],
      notificationEventType: "pr-open",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 18,
      pullRequestNumber: 19,
      expectedHeadSha: "old",
    };
    const writePending = {
      interactionId: "ai_1",
      tokenDigest: "b".repeat(64),
      state: "pending",
      allowedActions: ["approve"],
      notificationEventType: "approval-needed",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 18,
      approvalContextDigest: "ctx",
    };
    const ambiguous = {
      interactionId: "ai_2",
      tokenDigest: "c".repeat(64),
      state: "pending",
      allowedActions: ["approve"],
      notificationEventType: "approval-needed",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 99,
      approvalContextDigest: "ctx",
    };

    expect(
      classifyHumanDecision(mergePending, { pullRequest: { state: "MERGED" } }).classification,
    ).toBe("STALE");
    expect(
      classifyHumanDecision(writePending, {
        issue: { state: "OPEN", labels: ["agent:done"] },
      }).classification,
    ).toBe("STALE");
    expect(
      classifyHumanDecision(ambiguous, {
        issue: { state: "OPEN", labels: ["agent:implementing"] },
      }).classification,
    ).toBe("INCONSISTENT");

    const first = reconcileStaleHumanDecisions({
      stateRoot: "/tmp",
      interactions: [mergePending, writePending, ambiguous],
      evidenceFor: (interaction: { interactionId: string }) => {
        if (interaction.interactionId === "mi_1") return { pullRequest: { state: "MERGED" } };
        if (interaction.interactionId === "ai_1") return { issue: { state: "OPEN", labels: ["agent:done"] } };
        return { issue: { state: "OPEN", labels: ["agent:implementing"] } };
      },
      writeInteraction: (_root: string, next: unknown) => {
        written.push(next);
      },
      dryRun: false,
    });
    expect(first.filter((r: { mutated: boolean }) => r.mutated)).toHaveLength(2);
    expect(first.find((r: { interactionId: string }) => r.interactionId === "ai_2").mutated).toBe(false);
    expect(first.find((r: { interactionId: string }) => r.interactionId === "ai_2").recommended).toBe("fail-closed");

    // idempotent: already superseded skipped (only pending/processing considered)
    written.length = 0;
    const second = reconcileStaleHumanDecisions({
      stateRoot: "/tmp",
      interactions: written.length === 0 ? [{ ...mergePending, state: "superseded" }] : [],
      evidenceFor: () => ({ pullRequest: { state: "MERGED" } }),
      writeInteraction: (_root: string, next: unknown) => written.push(next),
      dryRun: false,
    });
    expect(second).toEqual([]);
    expect(written).toEqual([]);
  });

  it("delivery creates defer tokens for approval-needed and pr-open", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { readActionInteractions } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const capture: { presentation: TelegramPresentation | null } = { presentation: null };
    await deliverTelegramNotification({
      stateRoot,
      event: writeEvent(),
      send: async (_message: string, opts: { presentation: TelegramPresentation }) => {
        capture.presentation = opts.presentation;
        return { provider: "telegram", messageId: "900" };
      },
    });
    expect(capture.presentation?.blocks?.[0]?.buttons?.some((b: TelegramButton) => b.label === "⏸ 保留")).toBe(true);
    const writeInteractions = readActionInteractions(stateRoot);
    expect(writeInteractions.some((i: { allowedActions: string[] }) => i.allowedActions.includes("defer"))).toBe(true);

    const stateRoot2 = await tempState();
    await deliverTelegramNotification({
      stateRoot: stateRoot2,
      event: mergeEvent(),
      send: async (_message: string, opts: { presentation: TelegramPresentation }) => {
        capture.presentation = opts.presentation;
        return { provider: "telegram", messageId: "901" };
      },
    });
    const mergeInteractions = readActionInteractions(stateRoot2);
    expect(mergeInteractions.some((i: { allowedActions: string[] }) => i.allowedActions.includes("merge"))).toBe(true);
    expect(mergeInteractions.some((i: { allowedActions: string[] }) => i.allowedActions.includes("defer"))).toBe(true);
  });

  it("reconciles obsolete Recovery when target lifecycle is terminal with strong evidence", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { classifyHumanDecision, reconcileStaleHumanDecisions } = await import("../scripts/telegram-actions/quiescence.mjs");
    const recovery = {
      interactionId: "ai_stop_1",
      tokenDigest: "d".repeat(64),
      state: "pending",
      allowedActions: ["stop"],
      notificationEventType: "blocked",
      repositoryOwner: "kyamada1928",
      repositoryName: "Habit",
      issueNumber: 1,
      failedClaimRunId: "failed-run-1",
      failureReasonCode: "no-changes-produced",
    };

    expect(
      classifyHumanDecision(recovery, {
        issue: { state: "OPEN", labels: ["agent:done"] },
        writeClaim: { state: "merged", runId: "success-run-2", pullRequestNumber: 2 },
        implementationPullRequest: { number: 2, state: "MERGED" },
        failedWriteClaimSuperseded: true,
      }),
    ).toMatchObject({ classification: "STALE", reasonCode: "recovery-target-terminal" });

    expect(
      classifyHumanDecision(recovery, {
        issue: { state: "OPEN", labels: ["agent:done"] },
      }),
    ).toMatchObject({ classification: "INCONSISTENT", reasonCode: "recovery-evidence-ambiguous" });

    expect(
      classifyHumanDecision(recovery, {
        issue: { state: "OPEN", labels: ["agent:blocked"] },
        writeClaim: { state: "blocked", runId: "failed-run-1" },
      }),
    ).toMatchObject({ classification: "LIVE", reasonCode: "live-recovery" });

    expect(
      classifyHumanDecision(recovery, {
        issue: { state: "OPEN", labels: ["agent:done"] },
        writeClaim: { state: "blocked", runId: "failed-run-1" },
      }),
    ).toMatchObject({ classification: "INCONSISTENT", reasonCode: "recovery-active-label-mismatch" });

    const written: Array<{ state: string; reasonCode: string }> = [];
    const results = reconcileStaleHumanDecisions({
      stateRoot: "/tmp",
      interactions: [recovery],
      evidenceFor: () => ({
        issue: { state: "OPEN", labels: ["agent:done"] },
        writeClaim: { state: "merged", runId: "success-run-2", pullRequestNumber: 2 },
        implementationPullRequest: { number: 2, state: "MERGED" },
        failedWriteClaimSuperseded: true,
      }),
      writeInteraction: (_root: string, next: { state: string; reasonCode: string }) => written.push(next),
      dryRun: false,
    });
    expect(results[0].mutated).toBe(true);
    expect(written[0]).toMatchObject({ state: "superseded", reasonCode: "recovery-target-terminal" });
  });

  it("reconciles obsolete Write decisions only with strong terminal evidence; human:done alone fails closed", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { classifyHumanDecision, reconcileStaleHumanDecisions } = await import("../scripts/telegram-actions/quiescence.mjs");
    const writePending = {
      interactionId: "ai_w1",
      tokenDigest: "e".repeat(64),
      state: "pending",
      allowedActions: ["decline"],
      notificationEventType: "approval-needed",
      repositoryOwner: "kyamada1928",
      repositoryName: "idea-foundry",
      issueNumber: 17,
    };

    expect(
      classifyHumanDecision(writePending, {
        issue: { state: "OPEN", labels: ["human:done"] },
      }),
    ).toMatchObject({ classification: "INCONSISTENT", reasonCode: "human-done-insufficient-evidence" });

    expect(
      classifyHumanDecision(writePending, {
        issue: { state: "OPEN", labels: ["human:done"] },
        writeClaimExists: true,
        writeClaim: { state: "pr-open", pullRequestNumber: 18 },
        implementationPullRequest: { number: 18, state: "MERGED" },
        implementationPullRequestBound: true,
      }),
    ).toMatchObject({ classification: "STALE", reasonCode: "implementation-pr-already-merged" });

    expect(
      classifyHumanDecision(writePending, {
        issue: { state: "OPEN", labels: ["human:done"] },
        writeClaimExists: true,
        writeClaim: { state: "merged", pullRequestNumber: 18 },
      }),
    ).toMatchObject({ classification: "STALE", reasonCode: "write-claim-exists" });

    expect(
      classifyHumanDecision(writePending, {
        issue: { state: "OPEN", labels: ["agent:analyzed"] },
      }),
    ).toMatchObject({ classification: "LIVE", reasonCode: "live-write-approval" });

    const liveUntouched = {
      ...writePending,
      interactionId: "ai_live",
      issueNumber: 55,
    };
    const written: unknown[] = [];
    const results = reconcileStaleHumanDecisions({
      stateRoot: "/tmp",
      interactions: [writePending, liveUntouched],
      evidenceFor: (interaction: { interactionId: string }) => {
        if (interaction.interactionId === "ai_live") {
          return { issue: { state: "OPEN", labels: ["agent:analyzed"] } };
        }
        return {
          issue: { state: "OPEN", labels: ["human:done"] },
          writeClaimExists: true,
          writeClaim: { state: "pr-open", pullRequestNumber: 18 },
          implementationPullRequest: { number: 18, state: "MERGED" },
          implementationPullRequestBound: true,
        };
      },
      writeInteraction: (_root: string, next: unknown) => written.push(next),
      dryRun: false,
    });
    expect(results.find((r: { interactionId: string }) => r.interactionId === "ai_w1").mutated).toBe(true);
    expect(results.find((r: { interactionId: string }) => r.interactionId === "ai_live").mutated).toBe(false);
    expect(results.find((r: { interactionId: string }) => r.interactionId === "ai_live").classification).toBe("LIVE");
    expect(written).toHaveLength(1);

    // deferred remains untouched by reconciler (non-pending)
    const deferred = { ...writePending, interactionId: "ai_def", state: "deferred" };
    const deferredPass = reconcileStaleHumanDecisions({
      stateRoot: "/tmp",
      interactions: [deferred],
      evidenceFor: () => ({ issue: { state: "OPEN", labels: ["agent:analyzed"] } }),
      writeInteraction: () => {
        throw new Error("must not mutate deferred");
      },
      dryRun: false,
    });
    expect(deferredPass).toEqual([]);
  });
});
