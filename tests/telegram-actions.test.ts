import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-m15-"));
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

function event(eventType = "approval-needed") {
  return {
    repoKey: "bookshelf",
    githubRepo: "kyamada1928/BookShelf",
    repositoryName: "BookShelf",
    issueNumber: 15,
    eventType,
    claimRunId: "read-1",
    approvalContextDigest: "ctx-1",
    message: "safe notification",
  };
}

type ReadOnlyClaim = { state: string; approvalContextDigest?: string };
type TelegramButton = { label: string; value?: string; url?: string };

function githubHarness(labels = ["agent:analyzed"], readOnlyClaim: ReadOnlyClaim | null = { state: "analyzed", approvalContextDigest: "ctx-1" }) {
  const comments: Array<{ body: string }> = [];
  const transitions: string[] = [];
  return {
    comments,
    transitions,
    github: {
      getIssue: async () => ({ number: 15, state: "OPEN", labels, body: "SECRET" }),
      readOnlyClaim: async () => readOnlyClaim,
      writeClaimExists: async () => false,
      transitionLabels: async ({ remove, add }: { remove: string; add: string }) => {
        transitions.push(`${remove}->${add}`);
        labels.splice(labels.indexOf(remove), 1, add);
      },
      listComments: async () => comments.map((comment, id) => ({ id: id + 1, body: comment.body })),
      createComment: async ({ body }: { body: string }) => {
        comments.push({ body });
        return { id: comments.length };
      },
    },
  };
}

describe("M-15 Telegram action cards", () => {
  it("builds fixed safe buttons without leaking repo issue action details in callback data", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { buildTelegramActionCard } = await import("../scripts/telegram-actions/cards.mjs");
    const card = buildTelegramActionCard({ event: event("approval-needed"), tokens: { approve: "opaque123", decline: "opaque456", answer: "opaque789", defer: "opaqueDefer" }, issueUrl: "https://github.com/kyamada1928/BookShelf/issues/15" });
    expect(card.blocks[0].buttons.map((button: TelegramButton) => button.label)).toEqual([
      "承認して実行",
      "今回は見送る",
      "⏸ 保留",
      "補足を送る",
      "GitHubで確認",
    ]);
    const callbackData = card.blocks[0].buttons.map((button: TelegramButton) => button.value).filter(Boolean).join("\n");
    expect(callbackData).toContain("ak:opaque123");
    expect(callbackData).toContain("ak:opaque456");
    expect(callbackData).toContain("ak:opaque789");
    expect(callbackData).not.toMatch(/BookShelf|kyamada1928|issue-?15|approve|decline|stop|answer|ctx-1/u);

    const pr = buildTelegramActionCard({ event: { ...event("pr-open"), pullRequestNumber: 16 }, tokens: { merge: "opaque456", defer: "opaqueDefer16" }, prUrl: "https://github.com/kyamada1928/BookShelf/pull/16" });
    expect(pr.blocks[0].buttons).toEqual([
      { label: "PRを確認", url: "https://github.com/kyamada1928/BookShelf/pull/16" },
      { label: "レビュー済み・マージ", value: "ak:opaque456", style: "success" },
      { label: "⏸ 保留", value: "ak:opaqueDefer16", style: "secondary" },
    ]);
  });

  it("builds PR ready human review and merge buttons with opaque callback data", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { buildTelegramActionCard } = await import("../scripts/telegram-actions/cards.mjs");
    const card = buildTelegramActionCard({
      event: { ...event("pr-open"), pullRequestNumber: 20 },
      tokens: { merge: "mergeOpaque123", defer: "deferOpaque123" },
      prUrl: "https://github.com/kyamada1928/BookShelf/pull/20",
    });
    const buttons = card.blocks[0].buttons;
    expect(buttons).toEqual([
      { label: "PRを確認", url: "https://github.com/kyamada1928/BookShelf/pull/20" },
      { label: "レビュー済み・マージ", value: "ak:mergeOpaque123", style: "success" },
      { label: "⏸ 保留", value: "ak:deferOpaque123", style: "secondary" },
    ]);
    expect(String(buttons[1].value)).not.toMatch(/BookShelf|kyamada1928|issue-?15|pr-?20|merge:/u);
  });
});

describe("M-15 Telegram callback actions", () => {
  it("does not process a callback while reconciliation owns its interaction lock", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { acquireDurableArtifactLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const created = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-locked" }, allowedActions: ["approve"] });
    const digest = created.tokenDigest;
    const interactionFile = path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json");
    const release = acquireDurableArtifactLock(interactionFile);
    const h = githubHarness();
    try {
      await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${created.token}`, action: "approve", senderId: "100" }, trustedSenderIds: ["100"], github: h.github })).resolves.toMatchObject({ result: "rejected", reasonCode: "interaction-busy", canonicalMutationAttempted: false });
    } finally {
      release();
    }
    expect(h.transitions).toEqual([]);
    expect(h.comments).toEqual([]);
  });

  it("approves exactly analyzed issues, comments once, and dispatches once across duplicate clicks", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const created = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-1" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z") });
    const h = githubHarness();

    const first = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${created.token}`, action: "approve", senderId: "100" },
      trustedSenderIds: ["100"],
      github: h.github,
      now: () => new Date("2026-07-29T00:01:00.000Z"),
    });
    const duplicate = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${created.token}`, action: "approve", senderId: "100" },
      trustedSenderIds: ["100"],
      github: h.github,
    });

    expect(first).toMatchObject({ result: "approved", canonicalMutationSucceeded: true, dispatchRequested: true, interactionState: "consumed" });
    expect(duplicate).toMatchObject({ result: "already-consumed", deduplicated: true, dispatchRequested: false });
    expect(h.transitions).toEqual(["agent:analyzed->agent:write-approved"]);
    expect(h.comments.filter((comment) => comment.body.includes("Agent action approved via Telegram."))).toHaveLength(1);
    const dispatchDir = path.join(stateRoot, "dispatch-requests", "kyamada1928--BookShelf", "issue-15");
    expect(await fs.readdir(dispatchDir)).toHaveLength(1);
  });

  it("rejects expired stale digest mismatch untrusted and existing write claim without canonical mutation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const expired = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-1" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z"), ttlMs: 1 });
    const h = githubHarness();
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${expired.token}`, action: "approve", senderId: "100" }, trustedSenderIds: ["100"], github: h.github, now: () => new Date("2026-07-29T00:00:01.000Z") })).resolves.toMatchObject({ result: "rejected", reasonCode: "expired" });

    const untrusted = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-2" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z") });
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${untrusted.token}`, action: "approve", senderId: "999" }, trustedSenderIds: ["100"], github: h.github })).resolves.toMatchObject({ result: "rejected", reasonCode: "sender-not-allowed" });
    const stale = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-3" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z") });
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${stale.token}`, action: "approve", senderId: "100" }, trustedSenderIds: ["100"], github: githubHarness(["agent:blocked"]).github, now: () => new Date("2026-07-29T00:01:00.000Z") })).resolves.toMatchObject({ result: "rejected", reasonCode: "stale-action" });
    const digestMismatch = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-4" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z") });
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${digestMismatch.token}`, action: "approve", senderId: "100" }, trustedSenderIds: ["100"], github: githubHarness(["agent:analyzed"], { state: "analyzed", approvalContextDigest: "other" }).github, now: () => new Date("2026-07-29T00:01:00.000Z") })).resolves.toMatchObject({ result: "rejected", reasonCode: "approval-context-digest-mismatch" });
    const existingWrite = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-5" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z") });
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${existingWrite.token}`, action: "approve", senderId: "100" }, trustedSenderIds: ["100"], github: { ...h.github, writeClaimExists: async () => true }, now: () => new Date("2026-07-29T00:01:00.000Z") })).resolves.toMatchObject({ result: "rejected", reasonCode: "write-claim-exists" });
    expect(h.transitions).toEqual([]);
  });

  it("finalizes expired and rejected action cards without making canonical mutations", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const expired = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-expired" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z"), ttlMs: 1 });
    const stale = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-stale" }, allowedActions: ["approve"], now: new Date("2026-07-29T00:00:00.000Z") });
    const edits: Array<{ text: string; presentation?: { blocks?: unknown[] } }> = [];
    const github = {
      ...githubHarness(["agent:blocked"]).github,
      updateTelegramMessage: async (payload: { text: string; presentation?: { blocks?: unknown[] } }) => {
        edits.push(payload);
      },
    };
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${expired.token}`, action: "approve", senderId: "100" }, trustedSenderIds: ["100"], github, now: () => new Date("2026-07-29T00:00:01.000Z") })).resolves.toMatchObject({ result: "rejected", reasonCode: "expired", canonicalMutationAttempted: false, messageUpdated: true });
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${stale.token}`, action: "approve", senderId: "100" }, trustedSenderIds: ["100"], github, now: () => new Date("2026-07-29T00:01:00.000Z") })).resolves.toMatchObject({ result: "rejected", reasonCode: "stale-action", canonicalMutationAttempted: false, messageUpdated: true });
    expect(edits.map((edit) => edit.presentation)).toEqual([{ blocks: [] }, { blocks: [] }]);
    expect(edits[0]?.text).toContain("期限切れ");
    expect(edits[1]?.text).toContain("却下済み");
  });

  it("declines without dispatch and stop creates cooperative cancellation only", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const decline = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-1" }, allowedActions: ["decline"] });
    const h = githubHarness();
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${decline.token}`, action: "decline", senderId: "100" }, trustedSenderIds: ["100"], github: h.github })).resolves.toMatchObject({ result: "declined", dispatchRequested: false });
    expect(h.transitions).toEqual(["agent:analyzed->agent:blocked"]);

    const stop = createActionInteraction({ stateRoot, event: { ...event("implementing"), eventType: "implementing" }, telegramMessageReference: { provider: "telegram", messageId: "tg-2" }, allowedActions: ["stop"] });
    await expect(processTelegramActionCallback({ stateRoot, callback: { data: `ak:${stop.token}`, action: "stop", senderId: "100" }, trustedSenderIds: ["100"], github: githubHarness(["agent:implementing"]).github })).resolves.toMatchObject({ result: "stop-requested" });
    const cancel = await fs.readFile(path.join(stateRoot, "cancellation-requests", "kyamada1928--BookShelf", "issue-15", "cancel.json"), "utf8");
    expect(cancel).toContain("human-stop-requested");
  });

  it("merges a SHA-pinned PR once after human callback and converges Issue and claim to terminal state", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createMergeInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const expectedHeadSha = "a".repeat(40);
    const merge = createMergeInteraction({
      stateRoot,
      event: { ...event("pr-open"), pullRequestNumber: 20, expectedHeadSha, baseBranch: "main", qualityGateResult: "WARN", verificationResult: "PASS", failureCount: 0 },
      telegramMessageReference: { provider: "telegram", messageId: "tg-pr" },
      now: new Date("2026-07-29T00:00:00.000Z"),
    });
    const calls: string[] = [];
    const claim = {
      state: "pr-open",
      runId: "write-1",
      branchName: "agent/issue-15-implementation",
      commitSha: expectedHeadSha,
      pullRequestNumber: 20,
      approvalContextDigest: "ctx-1",
    };
    const github = {
      getIssue: async () => ({ number: 15, state: "OPEN", labels: ["agent:pr-open"], body: "SECRET" }),
      readWriteClaim: async () => claim,
      cancellationRequested: async () => false,
      getPullRequest: async () => ({
        number: 20,
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "agent/issue-15-implementation",
        headRefOid: expectedHeadSha,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        requiredChecksStatus: "PASS",
      }),
      commitExists: async ({ sha }: { sha: string }) => sha === expectedHeadSha,
      markReadyForReview: async () => calls.push("ready"),
      mergePullRequest: async (args: { expectedHeadSha: string; admin?: boolean; force?: boolean }) => {
        expect(args.expectedHeadSha).toBe(expectedHeadSha);
        expect(args.admin).not.toBe(true);
        expect(args.force).not.toBe(true);
        calls.push("merge");
        return { mergedCommitSha: "b".repeat(40), mergedAt: "2026-07-29T00:02:00.000Z", mergeMethod: "merge" };
      },
      getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-07-29T00:02:00.000Z" }),
      transitionLabels: async ({ remove, add }: { remove: string; add: string }) => calls.push(`${remove}->${add}`),
      updateWriteClaimTerminal: async (patch: Record<string, unknown>) => {
        calls.push(`claim:${patch.state}:${patch.mergedCommitSha}`);
        claim.state = String(patch.state);
      },
      listComments: async () => [],
      createComment: async () => calls.push("comment"),
      updateTelegramMessage: async () => {
        calls.push("telegram");
        throw new Error("telegram edit failed");
      },
    };

    const first = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github,
      now: () => new Date("2026-07-29T00:01:00.000Z"),
    });
    const duplicate = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: { ...github, getPullRequest: async () => ({ state: "MERGED", headRefOid: expectedHeadSha, mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-07-29T00:02:00.000Z" }) },
    });

    expect(first).toMatchObject({ result: "merged", canonicalMutationSucceeded: true, interactionState: "consumed", messageUpdated: false });
    expect(duplicate).toMatchObject({ result: "already-completed", deduplicated: true });
    expect(calls.filter((call) => call === "merge")).toHaveLength(1);
    expect(calls).toContain("agent:pr-open->agent:done");
    expect(calls).toContain(`claim:merged:${"b".repeat(40)}`);
    expect(calls).toContain("comment");
  });

  it("finalizes successful merge cards by removing buttons and showing reviewed SHA", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createMergeInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const expectedHeadSha = "a".repeat(40);
    const merge = createMergeInteraction({
      stateRoot,
      event: { ...event("pr-open"), pullRequestNumber: 20, expectedHeadSha, baseBranch: "main", qualityGateResult: "PASS", verificationResult: "PASS", failureCount: 0 },
      telegramMessageReference: { provider: "telegram", messageId: "tg-pr" },
      now: new Date("2026-07-29T00:00:00.000Z"),
    });
    const edits: Array<{ text: string; presentation?: { blocks?: unknown[] } }> = [];
    const github = {
      getIssue: async () => ({ number: 15, state: "OPEN", labels: ["agent:pr-open"], body: "SECRET" }),
      readWriteClaim: async () => ({ state: "pr-open", runId: "write-1", branchName: "agent/issue-15-implementation", commitSha: expectedHeadSha, pullRequestNumber: 20, approvalContextDigest: "ctx-1" }),
      cancellationRequested: async () => false,
      getPullRequest: async () => ({ number: 20, state: "OPEN", isDraft: false, baseRefName: "main", headRefName: "agent/issue-15-implementation", headRefOid: expectedHeadSha, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", requiredChecksStatus: "PASS" }),
      commitExists: async () => true,
      mergePullRequest: async () => ({ mergedCommitSha: "b".repeat(40), mergedAt: "2026-07-29T00:02:00.000Z", mergeMethod: "merge" }),
      getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-07-29T00:02:00.000Z" }),
      transitionLabels: async () => {},
      updateWriteClaimTerminal: async () => {},
      listComments: async () => [],
      createComment: async () => ({}),
      updateTelegramMessage: async (payload: { text: string; presentation?: { blocks?: unknown[] } }) => {
        edits.push(payload);
      },
    };
    const result = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github,
      now: () => new Date("2026-07-29T00:01:00.000Z"),
    });
    expect(result).toMatchObject({ result: "merged", messageUpdated: true });
    expect(edits).toHaveLength(1);
    expect(edits[0]?.text).toContain("✅ マージ完了");
    expect(edits[0]?.text).toContain("BookShelf PR #20");
    expect(edits[0]?.text).toContain(`Reviewed SHA:\n${expectedHeadSha}`);
    expect(edits[0]?.presentation).toEqual({ blocks: [] });
  });

  it("duplicate merge callback after terminal completion is no-op and does not call GitHub again", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createMergeInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: { ...event("pr-open"), pullRequestNumber: 20, expectedHeadSha: "a".repeat(40), baseBranch: "main", qualityGateResult: "PASS", verificationResult: "PASS", failureCount: 0 },
      telegramMessageReference: { provider: "telegram", messageId: "tg-pr" },
      now: new Date("2026-07-29T00:00:00.000Z"),
    });
    await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 15, state: "OPEN", labels: ["agent:pr-open"], body: "SECRET" }),
        readWriteClaim: async () => ({ state: "pr-open", runId: "write-1", branchName: "agent/issue-15-implementation", commitSha: "a".repeat(40), pullRequestNumber: 20, approvalContextDigest: "ctx-1" }),
        cancellationRequested: async () => false,
        getPullRequest: async () => ({ number: 20, state: "OPEN", isDraft: false, baseRefName: "main", headRefName: "agent/issue-15-implementation", headRefOid: "a".repeat(40), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", requiredChecksStatus: "PASS" }),
        commitExists: async () => true,
        mergePullRequest: async () => ({ mergedCommitSha: "b".repeat(40), mergedAt: "2026-07-29T00:02:00.000Z", mergeMethod: "merge" }),
        getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-07-29T00:02:00.000Z" }),
        transitionLabels: async () => {},
        updateWriteClaimTerminal: async () => {},
        listComments: async () => [],
        createComment: async () => ({}),
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-07-29T00:01:00.000Z"),
    });
    const duplicate = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getPullRequest: async () => {
          throw new Error("duplicate callback must not call GitHub");
        },
      },
      now: () => new Date("2026-07-29T00:02:00.000Z"),
    });
    expect(duplicate).toMatchObject({ result: "already-completed", deduplicated: true, interactionState: "consumed" });
  });

  it("rapid double merge callback marks processing and executes merge once", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createMergeInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: { ...event("pr-open"), pullRequestNumber: 20, expectedHeadSha: "a".repeat(40), baseBranch: "main", qualityGateResult: "PASS", verificationResult: "PASS", failureCount: 0 },
      telegramMessageReference: { provider: "telegram", messageId: "tg-pr" },
      now: new Date("2026-07-29T00:00:00.000Z"),
    });
    let mergeCalls = 0;
    let releaseMerge!: () => void;
    const mergeStarted = new Promise<void>((resolve) => {
      releaseMerge = resolve;
    });
    const github = {
      getIssue: async () => ({ number: 15, state: "OPEN", labels: ["agent:pr-open"], body: "SECRET" }),
      readWriteClaim: async () => ({ state: "pr-open", runId: "write-1", branchName: "agent/issue-15-implementation", commitSha: "a".repeat(40), pullRequestNumber: 20, approvalContextDigest: "ctx-1" }),
      cancellationRequested: async () => false,
      getPullRequest: async () => ({ number: 20, state: "OPEN", isDraft: false, baseRefName: "main", headRefName: "agent/issue-15-implementation", headRefOid: "a".repeat(40), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", requiredChecksStatus: "PASS" }),
      commitExists: async () => true,
      mergePullRequest: async () => {
        mergeCalls += 1;
        await mergeStarted;
        return { mergedCommitSha: "b".repeat(40), mergedAt: "2026-07-29T00:02:00.000Z", mergeMethod: "merge" };
      },
      getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-07-29T00:02:00.000Z" }),
      transitionLabels: async () => {},
      updateWriteClaimTerminal: async () => {},
      listComments: async () => [],
      createComment: async () => ({}),
      updateTelegramMessage: async () => {},
    };
    const first = processTelegramActionCallback({ stateRoot, callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" }, trustedSenderIds: ["100"], github, now: () => new Date("2026-07-29T00:01:00.000Z") });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await processTelegramActionCallback({ stateRoot, callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" }, trustedSenderIds: ["100"], github, now: () => new Date("2026-07-29T00:01:01.000Z") });
    releaseMerge();
    await first;
    expect(second).toMatchObject({ result: "merge-attempting", deduplicated: true, interactionState: "processing" });
    expect(mergeCalls).toBe(1);
  });

  it("recovers agent:pr-open with its exact linked merged PR to agent:done without implementation dispatch or merge replay", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { recoverMergedPullRequestFinalization } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const calls: string[] = [];
    const expectedHeadSha = "a".repeat(40);
    const claim = {
      state: "pr-open",
      runId: "write-1",
      pid: 123,
      createdAt: "2026-07-29T00:00:00.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 35,
      baseCommitSha: "c".repeat(40),
      codexExitCode: 0,
      changeSetDigest: "d".repeat(64),
      branchName: "agent/issue-35-implementation",
      commitSha: expectedHeadSha,
      pullRequestNumber: 36,
      approvalContextDigest: "e".repeat(64),
    };
    const github = {
      getIssue: async () => ({ number: 35, state: "OPEN", labels: ["agent:pr-open"], body: "SECRET" }),
      readWriteClaim: async () => claim,
      getPullRequest: async ({ pullRequestNumber }: { pullRequestNumber: number }) => {
        calls.push(`get-pr:${pullRequestNumber}`);
        return { number: 36, state: "MERGED", headRefOid: expectedHeadSha, mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-08-24T00:02:00.000Z" };
      },
      ensureAgentDoneLabel: async () => calls.push("ensure-label"),
      updateWriteClaimTerminal: async (patch: Record<string, unknown>) => {
        calls.push(`claim:${patch.state}:${patch.pullRequestNumber}:${patch.mergedCommitSha}`);
        claim.state = String(patch.state);
      },
      transitionLabels: async ({ remove, add }: { remove: string; add: string }) => calls.push(`${remove}->${add}`),
      listComments: async () => [],
      createComment: async () => calls.push("comment"),
      mergePullRequest: async () => {
        throw new Error("recovery must not replay merge approval");
      },
      runWritePipeline: async () => {
        throw new Error("recovery must not dispatch implementation");
      },
    };

    const result = await recoverMergedPullRequestFinalization({
      stateRoot,
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 35,
      pullRequestNumber: 36,
      github,
      now: () => new Date("2026-08-24T00:03:00.000Z"),
    });

    expect(result).toMatchObject({ result: "finalized", canonicalMutationSucceeded: true, issueNumber: 35, pullRequestNumber: 36 });
    expect(calls).toEqual([
      "get-pr:36",
      "ensure-label",
      `claim:merged:36:${"b".repeat(40)}`,
      "agent:pr-open->agent:done",
      "comment",
    ]);
  });

  it("requires exact issue and PR binding when recovering merged PR finalization", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { recoverMergedPullRequestFinalization } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const base = {
      stateRoot,
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 35,
      pullRequestNumber: 36,
      now: () => new Date("2026-08-24T00:03:00.000Z"),
    };
    const github = {
      getIssue: async () => ({ number: 35, state: "OPEN", labels: ["agent:pr-open"] }),
      readWriteClaim: async () => ({
        state: "pr-open",
        repositoryOwner: "kyamada1928",
        repositoryName: "BookShelf",
        issueNumber: 35,
        branchName: "agent/issue-35-implementation",
        commitSha: "a".repeat(40),
        pullRequestNumber: 99,
        codexExitCode: 0,
        changeSetDigest: "d".repeat(64),
      }),
      getPullRequest: async () => ({ number: 36, state: "MERGED", headRefOid: "a".repeat(40), mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-08-24T00:02:00.000Z" }),
      transitionLabels: async () => {
        throw new Error("must not mutate labels on binding mismatch");
      },
    };
    await expect(recoverMergedPullRequestFinalization({ ...base, github })).resolves.toMatchObject({ result: "blocked", reasonCode: "claim-mismatch", canonicalMutationAttempted: false });
  });

  it("does not finalize when an unrelated merged PR is supplied", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { recoverMergedPullRequestFinalization } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    let mutations = 0;
    const result = await recoverMergedPullRequestFinalization({
      stateRoot,
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 35,
      pullRequestNumber: 37,
      github: {
        getIssue: async () => ({ number: 35, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => ({ state: "pr-open", repositoryOwner: "kyamada1928", repositoryName: "BookShelf", issueNumber: 35, branchName: "agent/issue-35-implementation", commitSha: "a".repeat(40), pullRequestNumber: 36, codexExitCode: 0, changeSetDigest: "d".repeat(64) }),
        getPullRequest: async () => ({ number: 37, state: "MERGED", headRefOid: "a".repeat(40), mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-08-24T00:02:00.000Z" }),
        transitionLabels: async () => {
          mutations += 1;
        },
      },
      now: () => new Date("2026-08-24T00:03:00.000Z"),
    });
    expect(result).toMatchObject({ result: "blocked", reasonCode: "claim-mismatch" });
    expect(mutations).toBe(0);
  });

  it("treats already agent:done replay as an idempotent no-op after verifying merged PR evidence", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { recoverMergedPullRequestFinalization } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    let mutations = 0;
    const result = await recoverMergedPullRequestFinalization({
      stateRoot,
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 35,
      pullRequestNumber: 36,
      github: {
        getIssue: async () => ({ number: 35, state: "OPEN", labels: ["agent:done"] }),
        readWriteClaim: async () => ({ state: "merged", repositoryOwner: "kyamada1928", repositoryName: "BookShelf", issueNumber: 35, branchName: "agent/issue-35-implementation", commitSha: "a".repeat(40), pullRequestNumber: 36, mergedCommitSha: "b".repeat(40), mergedAt: "2026-08-24T00:02:00.000Z", expectedReviewedHeadSha: "a".repeat(40), mergeMethod: "merge", cleanupStatus: "skipped", codexExitCode: 0, changeSetDigest: "d".repeat(64) }),
        getPullRequest: async () => ({ number: 36, state: "MERGED", headRefOid: "a".repeat(40), mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-08-24T00:02:00.000Z" }),
        transitionLabels: async () => {
          mutations += 1;
        },
        updateWriteClaimTerminal: async () => {
          mutations += 1;
        },
      },
      now: () => new Date("2026-08-24T00:03:00.000Z"),
    });
    expect(result).toMatchObject({ result: "already-finalized", deduplicated: true, canonicalMutationSucceeded: true });
    expect(mutations).toBe(0);
  });

  it("does not escalate authority while recovering finalization", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { recoverMergedPullRequestFinalization } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const result = await recoverMergedPullRequestFinalization({
      stateRoot,
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 35,
      pullRequestNumber: 36,
      github: {
        getIssue: async () => ({ number: 35, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => ({ state: "pr-open", repositoryOwner: "kyamada1928", repositoryName: "BookShelf", issueNumber: 35, branchName: "agent/issue-35-implementation", commitSha: "a".repeat(40), pullRequestNumber: 36, codexExitCode: 0, changeSetDigest: "d".repeat(64) }),
        getPullRequest: async () => ({ number: 36, state: "MERGED", headRefOid: "a".repeat(40), mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-08-24T00:02:00.000Z" }),
        ensureAgentDoneLabel: async () => {},
        updateWriteClaimTerminal: async (patch: Record<string, unknown>) => {
          expect(patch).not.toHaveProperty("admin");
          expect(patch).not.toHaveProperty("force");
        },
        transitionLabels: async () => {},
        listComments: async () => [],
        createComment: async () => ({}),
        markReadyForReview: async () => {
          throw new Error("must not replay review transition");
        },
        mergePullRequest: async () => {
          throw new Error("must not replay merge");
        },
      },
      now: () => new Date("2026-08-24T00:03:00.000Z"),
    });
    expect(result).toMatchObject({ result: "finalized" });
  });

  it("rejects merge when PR head SHA changed after notification", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createMergeInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: { ...event("pr-open"), pullRequestNumber: 20, expectedHeadSha: "a".repeat(40), baseBranch: "main", qualityGateResult: "PASS", verificationResult: "PASS", failureCount: 0 },
      telegramMessageReference: { provider: "telegram", messageId: "tg-pr" },
    });
    await expect(
      processTelegramActionCallback({
        stateRoot,
        callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
        trustedSenderIds: ["100"],
        github: {
          getIssue: async () => ({ state: "OPEN", labels: ["agent:pr-open"] }),
          readWriteClaim: async () => ({ state: "pr-open", runId: "write-1", branchName: "agent/issue-15-implementation", commitSha: "a".repeat(40), pullRequestNumber: 20, approvalContextDigest: "ctx-1" }),
          cancellationRequested: async () => false,
          getPullRequest: async () => ({ state: "OPEN", baseRefName: "main", headRefName: "agent/issue-15-implementation", headRefOid: "c".repeat(40), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", requiredChecksStatus: "PASS" }),
        },
      }),
    ).resolves.toMatchObject({ result: "rejected", reasonCode: "head-sha-changed", canonicalMutationAttempted: false });
  });
});

describe("M-15 answer mode", () => {
  it("captures next same-sender plain text without reply and treats approve words as comments only", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback, processAnswerModeMessage } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const action = createActionInteraction({ stateRoot, event: event(), telegramMessageReference: { provider: "telegram", messageId: "tg-1" }, allowedActions: ["answer"] });
    const h = githubHarness();
    await processTelegramActionCallback({ stateRoot, callback: { data: `ak:${action.token}`, action: "answer", senderId: "100" }, trustedSenderIds: ["100"], github: h.github });

    await expect(processAnswerModeMessage({ stateRoot, inbound: { senderId: "999", text: "wrong", fromBot: false }, trustedSenderIds: ["100"], github: h.github })).resolves.toMatchObject({ handled: false, reasonCode: "sender-not-allowed" });
    await expect(processAnswerModeMessage({ stateRoot, inbound: { senderId: "100", text: "承認", fromBot: false }, trustedSenderIds: ["100"], github: h.github })).resolves.toMatchObject({ handled: true, result: "written" });
    await expect(processAnswerModeMessage({ stateRoot, inbound: { senderId: "100", text: "again", fromBot: false }, trustedSenderIds: ["100"], github: h.github })).resolves.toMatchObject({ handled: false, reasonCode: "no-active-session" });
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]?.body).toContain("Human response via Telegram");
    expect(h.transitions).toEqual([]);
  });
});

describe("M-18 Telegram human merge", () => {
  it("builds PR ready human review and merge buttons with opaque callback data", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { buildTelegramActionCard } = await import("../scripts/telegram-actions/cards.mjs");
    const card = buildTelegramActionCard({
      event: { ...event("pr-open"), pullRequestNumber: 20 },
      tokens: { merge: "mergeOpaque123", defer: "deferOpaque123" },
      prUrl: "https://github.com/kyamada1928/BookShelf/pull/20",
    });
    const buttons = card.blocks[0].buttons;
    expect(buttons).toEqual([
      { label: "PRを確認", url: "https://github.com/kyamada1928/BookShelf/pull/20" },
      { label: "レビュー済み・マージ", value: "ak:mergeOpaque123", style: "success" },
      { label: "⏸ 保留", value: "ak:deferOpaque123", style: "secondary" },
    ]);
    expect(String(buttons[1].value)).not.toMatch(/issue-?15|pr-?20|approve|decline|stop|answer|merge:/u);
  });

  it("rejects merge when PR head SHA changed after notification", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createMergeInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: {
        ...event("pr-open"),
        pullRequestNumber: 20,
        expectedHeadSha: "a".repeat(40),
        baseBranch: "main",
        qualityGateResult: "PASS",
        verificationResult: "PASS",
        failureCount: 0,
      },
      telegramMessageReference: { provider: "telegram", messageId: "tg-pr" },
    });
    await expect(
      processTelegramActionCallback({
        stateRoot,
        callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
        trustedSenderIds: ["100"],
        github: {
          getIssue: async () => ({ state: "OPEN", labels: ["agent:pr-open"] }),
          readWriteClaim: async () => ({
            state: "pr-open",
            runId: "write-1",
            branchName: "agent/issue-15-implementation",
            commitSha: "a".repeat(40),
            pullRequestNumber: 20,
            approvalContextDigest: "ctx-1",
          }),
          cancellationRequested: async () => false,
          getPullRequest: async () => ({
            state: "OPEN",
            baseRefName: "main",
            headRefName: "agent/issue-15-implementation",
            headRefOid: "c".repeat(40),
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            requiredChecksStatus: "PASS",
          }),
        },
      }),
    ).resolves.toMatchObject({ result: "rejected", reasonCode: "head-sha-changed", canonicalMutationAttempted: false });
  });

  it("keeps write and merge buttons valid 24 hours later while the same gate is still pending", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, createMergeInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const write = createActionInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "tg-write" },
      allowedActions: ["approve"],
      now: new Date("2026-09-05T00:00:00.000Z"),
    });
    const merge = createMergeInteraction({
      stateRoot,
      event: { ...event("pr-open"), pullRequestNumber: 20, expectedHeadSha: "a".repeat(40), baseBranch: "main", qualityGateResult: "PASS", verificationResult: "PASS", failureCount: 0 },
      telegramMessageReference: { provider: "telegram", messageId: "tg-merge" },
      now: new Date("2026-09-05T00:00:00.000Z"),
    });
    const later = () => new Date("2026-09-06T00:00:00.000Z");
    const writeResult = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${write.token}`, action: "approve", senderId: "100" },
      trustedSenderIds: ["100"],
      github: githubHarness().github,
      now: later,
    });
    expect(writeResult).toMatchObject({ result: "approved" });
    const mergeResult = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 15, state: "OPEN", labels: ["agent:pr-open"], body: "SECRET" }),
        readWriteClaim: async () => ({ state: "pr-open", runId: "write-1", branchName: "agent/issue-15-implementation", commitSha: "a".repeat(40), pullRequestNumber: 20, approvalContextDigest: "ctx-1" }),
        cancellationRequested: async () => false,
        getPullRequest: async () => ({ number: 20, state: "OPEN", isDraft: false, baseRefName: "main", headRefName: "agent/issue-15-implementation", headRefOid: "a".repeat(40), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", requiredChecksStatus: "PASS" }),
        commitExists: async () => true,
        mergePullRequest: async () => ({ mergedCommitSha: "b".repeat(40), mergedAt: "2026-09-06T00:01:00.000Z", mergeMethod: "merge" }),
        getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "b".repeat(40) }, mergedAt: "2026-09-06T00:01:00.000Z" }),
        transitionLabels: async () => {},
        updateWriteClaimTerminal: async () => {},
        listComments: async () => [],
        createComment: async () => ({}),
        updateTelegramMessage: async () => {},
      },
      now: later,
    });
    expect(mergeResult).toMatchObject({ result: "merged" });
  });
});
