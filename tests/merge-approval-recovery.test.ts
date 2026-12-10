import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function tempState(): Promise<string> {
  const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "agent-kit-merge-recovery-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fsPromises.mkdir(stateRoot);
  return stateRoot;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fsPromises.rm(dir, { recursive: true, force: true });
  }
});

async function importMergeBridge() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  return import("../scripts/telegram-actions/bridge.mjs");
}

function event() {
  return {
    repoKey: "bookshelf",
    githubRepo: "kyamada1928/BookShelf",
    repositoryName: "BookShelf",
    issueNumber: 45,
    eventType: "pr-open",
    claimRunId: "write-45",
    approvalContextDigest: "ctx-45",
    pullRequestNumber: 46,
    expectedHeadSha: "5ef1385eb382237bf8b722f5a9e666d56604527c",
    baseBranch: "main",
    qualityGateResult: "WARN",
    verificationResult: "PASS",
    failureCount: 0,
    message: "Agent PR ready",
  };
}

function readInteraction(stateRoot: string, token: string) {
  const digest = crypto.createHash("sha256").update(token).digest("hex");
  return JSON.parse(
    fs.readFileSync(path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json"), "utf8"),
  );
}

function claim(headSha = event().expectedHeadSha) {
  return {
    state: "pr-open",
    runId: "write-45",
    repositoryOwner: "kyamada1928",
    repositoryName: "BookShelf",
    issueNumber: 45,
    branchName: "agent/issue-45-implementation",
    commitSha: headSha,
    pullRequestNumber: 46,
    approvalContextDigest: "ctx-45",
    codexExitCode: 0,
    changeSetDigest: "d".repeat(64),
  };
}

function pr(overrides: Record<string, unknown> = {}) {
  return {
    number: 46,
    state: "OPEN",
    isDraft: true,
    baseRefName: "main",
    headRefName: "agent/issue-45-implementation",
    headRefOid: event().expectedHeadSha,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    requiredChecksStatus: "PASS",
    mergedAt: null,
    mergeCommit: null,
    ...overrides,
  };
}

describe("merge approval transaction recovery", () => {
  it("approves exact HEAD and merges once", async () => {
    const { createMergeInteraction, processTelegramActionCallback } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const calls: string[] = [];
    const result = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ isDraft: false }),
        commitExists: async () => true,
        mergePullRequest: async ({ expectedHeadSha }: { expectedHeadSha: string }) => {
          calls.push(`merge:${expectedHeadSha}`);
          return { mergedCommitSha: "9".repeat(40), mergedAt: "2026-09-06T06:40:00.000Z", mergeMethod: "merge" };
        },
        getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "9".repeat(40) }, mergedAt: "2026-09-06T06:40:00.000Z" }),
        transitionLabels: async ({ remove, add }: { remove: string; add: string }) => calls.push(`${remove}->${add}`),
        updateWriteClaimTerminal: async (patch: { state: string }) => calls.push(`claim:${patch.state}`),
        listComments: async () => [],
        createComment: async () => calls.push("comment"),
        updateTelegramMessage: async () => calls.push("telegram"),
      },
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    expect(result).toMatchObject({ result: "merged", interactionState: "consumed" });
    expect(calls.filter((item) => item.startsWith("merge:"))).toEqual([`merge:${event().expectedHeadSha}`]);
    expect(readInteraction(stateRoot, merge.token)).toMatchObject({
      state: "consumed",
      resultAction: "merge",
      reviewedHeadSha: event().expectedHeadSha,
      humanApprovedAt: "2026-09-06T06:36:40.571Z",
    });
  });

  it("persists merge_blocked on conflict and does not consume the token", async () => {
    const { createMergeInteraction, processTelegramActionCallback } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const result = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
        commitExists: async () => true,
        mergePullRequest: async () => {
          throw new Error("must not merge a conflicting PR");
        },
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    expect(result).toMatchObject({ result: "merge-blocked", reasonCode: "merge-conflict", canonicalMutationAttempted: false });
    expect(result.result).not.toBe("already-completed");
    const stored = readInteraction(stateRoot, merge.token);
    expect(stored.state).toBe("merge_blocked");
    expect(stored.humanApprovedAt).toBe("2026-09-06T06:36:40.571Z");
    expect(stored.reviewedHeadSha).toBe(event().expectedHeadSha);
    expect(stored.mergeableAtAttempt).toBe("CONFLICTING");
  });

  it("does not strand processing when mergePullRequest throws", async () => {
    const { createMergeInteraction, processTelegramActionCallback } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const result = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ isDraft: false }),
        commitExists: async () => true,
        mergePullRequest: async () => {
          throw new Error("HTTP 405: Pull Request is not mergeable");
        },
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    expect(result).toMatchObject({ result: "merge-blocked", reasonCode: "merge-failed" });
    expect(readInteraction(stateRoot, merge.token).state).toBe("merge_blocked");
    expect(readInteraction(stateRoot, merge.token).state).not.toBe("processing");
  });

  it("replay of incomplete merge does not return already-completed while PR is open", async () => {
    const { createMergeInteraction, processTelegramActionCallback } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const github = {
      getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
      readWriteClaim: async () => claim(),
      cancellationRequested: async () => false,
      getPullRequest: async () => pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
      commitExists: async () => true,
      mergePullRequest: async () => {
        throw new Error("must not merge");
      },
      updateTelegramMessage: async () => {},
    };
    await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github,
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    const replay = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github,
      now: () => new Date("2026-09-06T06:37:00.000Z"),
    });
    expect(replay.result).not.toBe("already-completed");
    expect(replay.result).toBe("merge-blocked");
  });

  it("reuses same-HEAD approval once the PR becomes mergeable", async () => {
    const { createMergeInteraction, processTelegramActionCallback } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", isDraft: false }),
        commitExists: async () => true,
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    const calls: string[] = [];
    const recovered = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        commitExists: async () => true,
        mergePullRequest: async () => {
          calls.push("merge");
          return { mergedCommitSha: "9".repeat(40), mergedAt: "2026-09-06T06:40:00.000Z", mergeMethod: "merge" };
        },
        getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "9".repeat(40) }, mergedAt: "2026-09-06T06:40:00.000Z" }),
        transitionLabels: async () => {},
        updateWriteClaimTerminal: async () => {},
        listComments: async () => [],
        createComment: async () => ({}),
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-09-06T06:38:00.000Z"),
    });
    expect(recovered).toMatchObject({ result: "merged" });
    expect(calls).toEqual(["merge"]);
    expect(readInteraction(stateRoot, merge.token).state).toBe("consumed");
  });

  it("invalidates approval when HEAD changes and requests a replacement once", async () => {
    const { createMergeInteraction, processTelegramActionCallback, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
        commitExists: async () => true,
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    const currentHead = "df79422daf4d953c4f2947e5110f365b4216e672";
    const deliveries: Array<{ expectedHeadSha?: string }> = [];
    const first = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        getPullRequest: async () => pr({ headRefOid: currentHead, isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        mergePullRequest: async () => {
          throw new Error("must not merge changed HEAD");
        },
        updateTelegramMessage: async () => {},
      }),
      deliver: async ({ event: notifyEvent }: { event: { expectedHeadSha?: string } }) => {
        deliveries.push(notifyEvent);
        return { result: "delivered", actionInteractionId: "mi_replacement" };
      },
      now: () => new Date("2026-09-06T06:37:30.000Z"),
    });
    const second = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        getPullRequest: async () => pr({ headRefOid: currentHead, isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        mergePullRequest: async () => {
          throw new Error("must not merge changed HEAD");
        },
        updateTelegramMessage: async () => {},
      }),
      deliver: async ({ event: notifyEvent }: { event: { expectedHeadSha?: string } }) => {
        deliveries.push(notifyEvent);
        return { result: "delivered" };
      },
      now: () => new Date("2026-09-06T06:37:40.000Z"),
    });
    expect(first).toMatchObject({ result: "replacement-requested", replaced: 1 });
    expect(second).toMatchObject({ result: "already-replaced", replaced: 0 });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.expectedHeadSha).toBe(currentHead);
    expect(readInteraction(stateRoot, merge.token).state).toBe("superseded");
    const replay = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getPullRequest: async () => {
          throw new Error("superseded token must not merge");
        },
      },
      now: () => new Date("2026-09-06T06:38:00.000Z"),
    });
    expect(replay).toMatchObject({ result: "rejected", reasonCode: "head-sha-changed" });
    expect(replay.result).not.toBe("already-completed");
  });

  it("retries stranded processing after restart when HEAD is unchanged and mergeable", async () => {
    const { createMergeInteraction, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const digest = crypto.createHash("sha256").update(merge.token).digest("hex");
    const file = path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json");
    const stranded = {
      ...readInteraction(stateRoot, merge.token),
      state: "processing",
      processingAt: "2026-09-06T06:36:40.571Z",
      humanApprovedAt: "2026-09-06T06:36:40.571Z",
      reviewedHeadSha: event().expectedHeadSha,
    };
    fs.writeFileSync(file, `${JSON.stringify(stranded, null, 2)}\n`);
    const calls: string[] = [];
    const recovered = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ isDraft: false }),
        commitExists: async () => true,
        mergePullRequest: async () => {
          calls.push("merge");
          return { mergedCommitSha: "9".repeat(40), mergedAt: "2026-09-06T06:40:00.000Z", mergeMethod: "merge" };
        },
        getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "9".repeat(40) }, mergedAt: "2026-09-06T06:40:00.000Z" }),
        transitionLabels: async () => calls.push("agent:pr-open->agent:done"),
        updateWriteClaimTerminal: async () => calls.push("claim:merged"),
        listComments: async () => [],
        createComment: async () => ({}),
        updateTelegramMessage: async () => {},
      }),
      now: () => new Date("2026-09-06T06:50:00.000Z"),
    });
    expect(recovered).toMatchObject({ result: "merged", merged: 1 });
    expect(calls.filter((item) => item === "merge")).toEqual(["merge"]);
    expect(readInteraction(stateRoot, merge.token).state).toBe("consumed");
  });

  it("attempts bounded update-branch once on conflict then requests new approval if HEAD changes", async () => {
    const { createMergeInteraction, processTelegramActionCallback, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
        commitExists: async () => true,
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    const currentHead = "df79422daf4d953c4f2947e5110f365b4216e672";
    let updateCalls = 0;
    const recovered = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        getPullRequest: async () =>
          updateCalls === 0
            ? pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" })
            : pr({ headRefOid: currentHead, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", isDraft: true }),
        updatePullRequestBranch: async () => {
          updateCalls += 1;
          return { headRefOid: currentHead };
        },
        mergePullRequest: async () => {
          throw new Error("must not merge after HEAD change");
        },
        updateTelegramMessage: async () => {},
      }),
      deliver: async () => ({ result: "delivered" }),
      now: () => new Date("2026-09-06T06:37:17.000Z"),
    });
    expect(updateCalls).toBe(1);
    expect(recovered).toMatchObject({ result: "replacement-requested" });
    const again = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        getPullRequest: async () => pr({ headRefOid: currentHead, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        updatePullRequestBranch: async () => {
          updateCalls += 1;
          return { headRefOid: currentHead };
        },
        mergePullRequest: async () => {
          throw new Error("must not merge");
        },
      }),
      deliver: async () => ({ result: "delivered" }),
      now: () => new Date("2026-09-06T06:37:40.000Z"),
    });
    expect(updateCalls).toBe(1);
    expect(again).toMatchObject({ result: "already-replaced" });
  });

  it("does not create a second PR while recovering merge", async () => {
    const { createMergeInteraction, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const digest = crypto.createHash("sha256").update(merge.token).digest("hex");
    const file = path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json");
    fs.writeFileSync(
      file,
      `${JSON.stringify({ ...readInteraction(stateRoot, merge.token), state: "processing", processingAt: "2026-09-06T06:36:40.571Z", humanApprovedAt: "2026-09-06T06:36:40.571Z", reviewedHeadSha: event().expectedHeadSha }, null, 2)}\n`,
    );
    const recovered = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        getPullRequest: async () => pr({ isDraft: false }),
        commitExists: async () => true,
        mergePullRequest: async () => ({ mergedCommitSha: "9".repeat(40), mergedAt: "2026-09-06T06:40:00.000Z", mergeMethod: "merge" }),
        getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "9".repeat(40) }, mergedAt: "2026-09-06T06:40:00.000Z" }),
        createPullRequest: async () => {
          throw new Error("must not create another PR");
        },
        transitionLabels: async () => {},
        updateWriteClaimTerminal: async () => {},
        listComments: async () => [],
        createComment: async () => ({}),
        updateTelegramMessage: async () => {},
      }),
      now: () => new Date("2026-09-06T06:50:00.000Z"),
    });
    expect(recovered).toMatchObject({ result: "merged" });
  });

  it("in-flight second click says merging instead of already processed", async () => {
    const { createMergeInteraction, processTelegramActionCallback } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    const github = {
      getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
      readWriteClaim: async () => claim(),
      cancellationRequested: async () => false,
      getPullRequest: async () => pr({ isDraft: false }),
      commitExists: async () => true,
      mergePullRequest: async () => {
        await started;
        return { mergedCommitSha: "9".repeat(40), mergedAt: "2026-09-06T06:40:00.000Z", mergeMethod: "merge" };
      },
      getMergedPullRequest: async () => ({ state: "MERGED", mergeCommit: { oid: "9".repeat(40) }, mergedAt: "2026-09-06T06:40:00.000Z" }),
      transitionLabels: async () => {},
      updateWriteClaimTerminal: async () => {},
      listComments: async () => [],
      createComment: async () => ({}),
      updateTelegramMessage: async () => {},
    };
    const first = processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github,
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github,
      now: () => new Date("2026-09-06T06:36:41.000Z"),
    });
    release();
    await first;
    expect(second).toMatchObject({ result: "merge-attempting", interactionState: "processing" });
    expect(second.result).not.toBe("already-completed");
  });

  it("live-shaped stranded processing with changed HEAD requests replacement and does not merge", async () => {
    const { createMergeInteraction, processTelegramActionCallback, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const digest = crypto.createHash("sha256").update(merge.token).digest("hex");
    const file = path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json");
    const liveShaped = {
      ...readInteraction(stateRoot, merge.token),
      state: "processing",
      processingAt: "2026-09-06T06:36:40.571Z",
    };
    delete liveShaped.humanApprovedAt;
    delete liveShaped.mergeLockPid;
    delete liveShaped.reviewedHeadSha;
    fs.writeFileSync(file, `${JSON.stringify(liveShaped, null, 2)}\n`);
    const currentHead = "df79422daf4d953c4f2947e5110f365b4216e672";
    const replay = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ headRefOid: currentHead, isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        mergePullRequest: async () => {
          throw new Error("must not merge changed HEAD");
        },
        updateTelegramMessage: async () => {},
      },
      deliver: async () => ({ result: "delivered" }),
      now: () => new Date("2026-09-07T00:00:00.000Z"),
    });
    expect(replay.result).not.toBe("already-completed");
    expect(replay.reasonCode).toBe("head-sha-changed");
    const recovered = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        getPullRequest: async () => pr({ headRefOid: currentHead, isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        mergePullRequest: async () => {
          throw new Error("must not merge changed HEAD");
        },
        updateTelegramMessage: async () => {},
      }),
      deliver: async () => ({ result: "delivered" }),
      now: () => new Date("2026-09-07T00:00:10.000Z"),
    });
    expect(recovered).toMatchObject({ result: "already-replaced" });
    expect(readInteraction(stateRoot, merge.token).state).toBe("superseded");
    expect(readInteraction(stateRoot, merge.token).replacementHeadSha).toBe(currentHead);
  });

  it("does not send replacement merge approval when the issue is no longer waiting for merge", async () => {
    const { createMergeInteraction, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "535" },
    });
    const digest = crypto.createHash("sha256").update(merge.token).digest("hex");
    const file = path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json");
    fs.writeFileSync(
      file,
      `${JSON.stringify({ ...readInteraction(stateRoot, merge.token), state: "processing", processingAt: "2026-08-25T15:24:30.759Z" }, null, 2)}\n`,
    );
    const deliveries: unknown[] = [];
    const recovered = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:done"] }),
        getPullRequest: async () => pr({ state: "OPEN", headRefOid: "df79422daf4d953c4f2947e5110f365b4216e672" }),
        mergePullRequest: async () => {
          throw new Error("must not merge a closed merge gate");
        },
      }),
      deliver: async (payload: unknown) => {
        deliveries.push(payload);
        return { result: "delivered" };
      },
      now: () => new Date("2026-09-07T00:00:00.000Z"),
    });
    expect(deliveries).toEqual([]);
    expect(recovered.replaced).toBe(0);
    expect(readInteraction(stateRoot, merge.token).state).toBe("processing");
  });

  it("retries replacement delivery if the first Telegram send fails", async () => {
    const { createMergeInteraction, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    const digest = crypto.createHash("sha256").update(merge.token).digest("hex");
    const file = path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json");
    fs.writeFileSync(
      file,
      `${JSON.stringify({ ...readInteraction(stateRoot, merge.token), state: "processing", processingAt: "2026-09-06T06:36:40.571Z", humanApprovedAt: "2026-09-06T06:36:40.571Z", reviewedHeadSha: event().expectedHeadSha }, null, 2)}\n`,
    );
    const currentHead = "df79422daf4d953c4f2947e5110f365b4216e672";
    const deliveries: string[] = [];
    const first = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        getPullRequest: async () => pr({ headRefOid: currentHead, isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        mergePullRequest: async () => {
          throw new Error("must not merge changed HEAD");
        },
        updateTelegramMessage: async () => {},
      }),
      deliver: async () => {
        deliveries.push("fail");
        return { result: "delivery-failed" };
      },
      now: () => new Date("2026-09-07T00:00:00.000Z"),
    });
    expect(first).toMatchObject({ result: "merge-blocked" });
    expect(readInteraction(stateRoot, merge.token).state).toBe("merge_blocked");
    expect(readInteraction(stateRoot, merge.token).replacementRequestedAt).toBeUndefined();
    const second = await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor: () => ({
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        getPullRequest: async () => pr({ headRefOid: currentHead, isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }),
        mergePullRequest: async () => {
          throw new Error("must not merge changed HEAD");
        },
        updateTelegramMessage: async () => {},
      }),
      deliver: async () => {
        deliveries.push("ok");
        return { result: "delivered" };
      },
      now: () => new Date("2026-09-07T00:00:10.000Z"),
    });
    expect(second).toMatchObject({ result: "replacement-requested" });
    expect(deliveries).toEqual(["fail", "ok"]);
    expect(readInteraction(stateRoot, merge.token).state).toBe("superseded");
  });

  it("does not call update-branch a second time after a failed conflict recovery", async () => {
    const { createMergeInteraction, processTelegramActionCallback, recoverIncompleteMergeApprovals } = await importMergeBridge();
    const stateRoot = await tempState();
    const merge = createMergeInteraction({
      stateRoot,
      event: event(),
      telegramMessageReference: { provider: "telegram", messageId: "635" },
    });
    await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${merge.token}`, action: "merge", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
        readWriteClaim: async () => claim(),
        cancellationRequested: async () => false,
        getPullRequest: async () => pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
        commitExists: async () => true,
        updateTelegramMessage: async () => {},
      },
      now: () => new Date("2026-09-06T06:36:40.571Z"),
    });
    let updateCalls = 0;
    const githubFor = () => ({
      getIssue: async () => ({ number: 45, state: "OPEN", labels: ["agent:pr-open"] }),
      readWriteClaim: async () => claim(),
      getPullRequest: async () => pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
      updatePullRequestBranch: async () => {
        updateCalls += 1;
        throw new Error("update-branch failed");
      },
      mergePullRequest: async () => {
        throw new Error("must not merge conflicting PR");
      },
      updateTelegramMessage: async () => {},
    });
    await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor,
      now: () => new Date("2026-09-06T06:37:17.000Z"),
    });
    await recoverIncompleteMergeApprovals({
      stateRoot,
      githubFor,
      now: () => new Date("2026-09-06T06:37:40.000Z"),
    });
    expect(updateCalls).toBe(1);
    expect(readInteraction(stateRoot, merge.token).updateBranchAttempted).toBe(true);
  });
});
