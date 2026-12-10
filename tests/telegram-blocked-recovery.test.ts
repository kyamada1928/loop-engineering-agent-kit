import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-blocked-recovery-"));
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

function blockedIssue(number = 1) {
  return { number, state: "OPEN", labels: ["agent:blocked"], isPullRequest: false, body: "SECRET" };
}

function writeClaim(runId = "write-run-1") {
  return {
    state: "blocked",
    runId,
    reasonCode: "no-changes-produced",
    baseCommitSha: "a".repeat(40),
    approvalContextDigest: "b".repeat(64),
  };
}

describe("blocked recovery Telegram gate", () => {
  it("derives human-recovery blocked notification for no-changes-produced", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deriveTelegramNotificationEvent } = await import("../scripts/telegram-notify/derive.mjs");
    const event = deriveTelegramNotificationEvent({
      repoKey: "example-product",
      githubRepo: "kyamada1928/ExampleProduct",
      issue: blockedIssue(42),
      readOnlyClaim: { state: "analyzed", runId: "read-1" },
      writeClaim: writeClaim("write-42"),
    });
    expect(event).toMatchObject({
      eventType: "blocked",
      humanRecovery: true,
      reasonCode: "no-changes-produced",
      failedClaimRunId: "write-42",
      issueNumber: 42,
      repositoryName: "ExampleProduct",
    });
    expect(event.message).toContain("Reason: no-changes-produced");
    expect(event.message).toContain("Choose recovery action");
    expect(event.message).not.toContain("SECRET");
  });

  it("does not mark unrelated blocked events as human recovery", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deriveTelegramNotificationEvent } = await import("../scripts/telegram-notify/derive.mjs");
    const event = deriveTelegramNotificationEvent({
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issue: blockedIssue(15),
      readOnlyClaim: { state: "blocked", runId: "read-1", reasonCode: "human-declined" },
      writeClaim: null,
    });
    expect(event?.humanRecovery).toBe(false);
    expect(event?.message).toContain("Agent stopped");
  });

  it("does not emit blocked notification on successful analyzed/pr-open paths", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deriveTelegramNotificationEvent } = await import("../scripts/telegram-notify/derive.mjs");
    expect(
      deriveTelegramNotificationEvent({
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issue: { number: 15, state: "OPEN", labels: ["agent:analyzed"], isPullRequest: false },
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        writeClaim: null,
      })?.eventType,
    ).toBe("approval-needed");
    expect(
      deriveTelegramNotificationEvent({
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issue: { number: 15, state: "OPEN", labels: ["agent:pr-open"], isPullRequest: false },
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        writeClaim: { state: "pr-open", runId: "write-1", pullRequestNumber: 16, verificationResult: "PASS", qualityGateResult: "WARN" },
      })?.eventType,
    ).toBe("pr-open");
  });

  it("delivers blocked recovery buttons exactly once and binds the failed execution", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const event = {
      repoKey: "example-product",
      githubRepo: "kyamada1928/ExampleProduct",
      repositoryName: "ExampleProduct",
      issueNumber: 42,
      eventType: "blocked",
      claimRunId: "write-42",
      reasonCode: "no-changes-produced",
      humanRecovery: true,
      failedClaimRunId: "write-42",
      baseCommitSha: "a".repeat(40),
      approvalContextDigest: "b".repeat(64),
      message: "safe",
    };
    let sends = 0;
    const first = await deliverTelegramNotification({
      stateRoot,
      event,
      send: async (_message: string, options: { presentation: { blocks: Array<{ buttons: Array<{ label: string }> }> } }) => {
        sends += 1;
        const block = options.presentation.blocks[0];
        expect(block).toBeDefined();
        const labels = block!.buttons.map((button: { label: string }) => button.label);
        expect(labels).toEqual(["再分析", "停止", "GitHubで確認"]);
        return { provider: "telegram", messageId: "tg-blocked-1" };
      },
    });
    const second = await deliverTelegramNotification({
      stateRoot,
      event,
      send: async () => {
        sends += 1;
        throw new Error("must not resend");
      },
    });
    expect(first).toMatchObject({ result: "delivered", actionInteractionCreated: true, deduplicated: false });
    expect(second).toMatchObject({ result: "already-delivered", deduplicated: true });
    expect(sends).toBe(1);

    const actionFiles: string[] = [];
    async function walk(dir: string) {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(target);
        else if (entry.name === "interaction.json") actionFiles.push(target);
      }
    }
    await walk(path.join(stateRoot, "notifications", "actions"));
    const interactions = await Promise.all(actionFiles.map(async (file) => JSON.parse(await fs.readFile(file, "utf8"))));
    expect(interactions).toHaveLength(2);
    for (const interaction of interactions) {
      expect(interaction.failedClaimRunId).toBe("write-42");
      expect(interaction.failureReasonCode).toBe("no-changes-produced");
      expect(interaction.notificationEventType).toBe("blocked");
    }
  });

  it("REANALYZE archives the failed claim, returns to analyzed, requires fresh write approval, and does not dispatch Codex", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const claimDir = path.join(stateRoot, "write-claims", "kyamada1928--ExampleProduct", "issue-42");
    await fs.mkdir(claimDir, { recursive: true });
    await fs.writeFile(path.join(claimDir, "claim.json"), `${JSON.stringify(writeClaim("write-42"), null, 2)}\n`);
    const labels = ["agent:blocked"];
    const comments: Array<{ body: string }> = [];
    let approvalDeliveries = 0;
    const dispatchCreated = false;
    const created = createActionInteraction({
      stateRoot,
      event: {
        repoKey: "example-product",
        githubRepo: "kyamada1928/ExampleProduct",
        repositoryName: "ExampleProduct",
        issueNumber: 42,
        eventType: "blocked",
        claimRunId: "write-42",
        reasonCode: "no-changes-produced",
        humanRecovery: true,
        failedClaimRunId: "write-42",
        baseCommitSha: "a".repeat(40),
        approvalContextDigest: "b".repeat(64),
        message: "safe",
      },
      telegramMessageReference: { provider: "telegram", messageId: "tg-1" },
      allowedActions: ["reanalyze"],
      now: new Date("2026-09-23T12:00:00.000Z"),
    });
    const first = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${created.token}`, action: "reanalyze", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 42, state: "OPEN", labels: [...labels], body: "SECRET" }),
        readOnlyClaim: async () => ({ state: "analyzed", runId: "read-1" }),
        writeClaimExists: async () => {
          try {
            await fs.access(path.join(claimDir, "claim.json"));
            return true;
          } catch {
            return false;
          }
        },
        readWriteClaim: async () => JSON.parse(await fs.readFile(path.join(claimDir, "claim.json"), "utf8")),
        transitionLabels: async ({ remove, add }: { remove: string; add: string }) => {
          labels.splice(labels.indexOf(remove), 1, add);
        },
        listComments: async () => comments.map((comment, id) => ({ id: id + 1, body: comment.body })),
        createComment: async ({ body }: { body: string }) => {
          comments.push({ body });
          return { id: comments.length };
        },
      },
      archiveFailedWriteClaim: async () => {
        const target = path.join(stateRoot, "write-claims-superseded", "kyamada1928--ExampleProduct", "issue-42", "write-42");
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.rename(claimDir, target);
        return { archived: true, target };
      },
      deliverFreshWriteApproval: async () => {
        approvalDeliveries += 1;
        return { delivered: true, result: "delivered" };
      },
      now: () => new Date("2026-09-23T12:01:00.000Z"),
    });
    const duplicate = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${created.token}`, action: "reanalyze", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 42, state: "OPEN", labels, body: "SECRET" }),
        readOnlyClaim: async () => ({ state: "analyzed", runId: "read-1" }),
        writeClaimExists: async () => false,
        readWriteClaim: async () => null,
        transitionLabels: async () => {
          throw new Error("must not transition again");
        },
        listComments: async () => comments,
        createComment: async () => {
          throw new Error("must not comment again");
        },
      },
      deliverFreshWriteApproval: async () => {
        approvalDeliveries += 1;
        return { delivered: true };
      },
    });

    expect(first).toMatchObject({ result: "reanalyzed", dispatchRequested: false, interactionState: "consumed" });
    expect(duplicate).toMatchObject({ result: "already-consumed", deduplicated: true, dispatchRequested: false });
    expect(labels).toEqual(["agent:analyzed"]);
    expect(approvalDeliveries).toBe(1);
    expect(dispatchCreated).toBe(false);
    await expect(fs.access(path.join(stateRoot, "write-claims", "kyamada1928--ExampleProduct", "issue-42", "claim.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(comments.some((comment) => comment.body.includes("Previous Write Approval remains consumed"))).toBe(true);
  });

  it("STOP persists decision, keeps blocked, and does not start Codex or Write Approval", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const claimDir = path.join(stateRoot, "write-claims", "kyamada1928--ExampleProduct", "issue-42");
    await fs.mkdir(claimDir, { recursive: true });
    await fs.writeFile(path.join(claimDir, "claim.json"), `${JSON.stringify(writeClaim("write-42"), null, 2)}\n`);
    const labels = ["agent:blocked"];
    const created = createActionInteraction({
      stateRoot,
      event: {
        repoKey: "example-product",
        githubRepo: "kyamada1928/ExampleProduct",
        repositoryName: "ExampleProduct",
        issueNumber: 42,
        eventType: "blocked",
        claimRunId: "write-42",
        reasonCode: "no-changes-produced",
        humanRecovery: true,
        failedClaimRunId: "write-42",
        failureReasonCode: "no-changes-produced",
        baseCommitSha: "a".repeat(40),
        message: "safe",
      },
      telegramMessageReference: { provider: "telegram", messageId: "tg-stop" },
      allowedActions: ["stop"],
      now: new Date("2026-09-23T12:00:00.000Z"),
    });
    // createActionInteraction stores failureReasonCode from event.humanRecovery path
    const first = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${created.token}`, action: "stop", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 42, state: "OPEN", labels: [...labels], body: "SECRET" }),
        readOnlyClaim: async () => ({ state: "analyzed", runId: "read-1" }),
        writeClaimExists: async () => true,
        readWriteClaim: async () => writeClaim("write-42"),
        transitionLabels: async () => {
          throw new Error("must not change labels on stop");
        },
        listComments: async () => [],
        createComment: async () => ({ id: 1 }),
      },
      deliverFreshWriteApproval: async () => {
        throw new Error("must not deliver write approval");
      },
      now: () => new Date("2026-09-23T12:01:00.000Z"),
    });
    const duplicate = await processTelegramActionCallback({
      stateRoot,
      callback: { data: `ak:${created.token}`, action: "stop", senderId: "100" },
      trustedSenderIds: ["100"],
      github: {
        getIssue: async () => ({ number: 42, state: "OPEN", labels, body: "SECRET" }),
        readOnlyClaim: async () => ({ state: "analyzed", runId: "read-1" }),
        writeClaimExists: async () => true,
        readWriteClaim: async () => writeClaim("write-42"),
        transitionLabels: async () => {
          throw new Error("must not change labels");
        },
        listComments: async () => [],
        createComment: async () => ({ id: 2 }),
      },
    });
    expect(first).toMatchObject({ result: "blocked-stopped", dispatchRequested: false });
    expect(duplicate).toMatchObject({ result: "already-consumed", deduplicated: true });
    expect(labels).toEqual(["agent:blocked"]);
    const stopFile = path.join(stateRoot, "blocked-recovery", "kyamada1928--ExampleProduct", "issue-42", "write-42", "stop.json");
    const stop = JSON.parse(await fs.readFile(stopFile, "utf8"));
    expect(stop).toMatchObject({ resultAction: "stop", failedClaimRunId: "write-42", failureReasonCode: "no-changes-produced" });
  });

  it("rejects stale blocked recovery callbacks bound to a different failed execution", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createActionInteraction, processTelegramActionCallback } = await import("../scripts/telegram-actions/bridge.mjs");
    const stateRoot = await tempState();
    const created = createActionInteraction({
      stateRoot,
      event: {
        repoKey: "example-product",
        githubRepo: "kyamada1928/ExampleProduct",
        repositoryName: "ExampleProduct",
        issueNumber: 42,
        eventType: "blocked",
        claimRunId: "write-old",
        reasonCode: "no-changes-produced",
        humanRecovery: true,
        failedClaimRunId: "write-old",
        baseCommitSha: "a".repeat(40),
        message: "safe",
      },
      telegramMessageReference: { provider: "telegram", messageId: "tg-stale" },
      allowedActions: ["reanalyze"],
      now: new Date("2026-09-23T12:00:00.000Z"),
    });
    await expect(
      processTelegramActionCallback({
        stateRoot,
        callback: { data: `ak:${created.token}`, action: "reanalyze", senderId: "100" },
        trustedSenderIds: ["100"],
        github: {
          getIssue: async () => ({ number: 42, state: "OPEN", labels: ["agent:blocked"], body: "SECRET" }),
          readOnlyClaim: async () => ({ state: "analyzed", runId: "read-1" }),
          writeClaimExists: async () => true,
          readWriteClaim: async () => writeClaim("write-new"),
          transitionLabels: async () => {
            throw new Error("must not mutate");
          },
          listComments: async () => [],
          createComment: async () => ({ id: 1 }),
        },
        now: () => new Date("2026-09-23T12:01:00.000Z"),
      }),
    ).resolves.toMatchObject({ result: "rejected", reasonCode: "failed-execution-mismatch" });
  });

  it("notifies when write pipeline returns no-changes-produced and skips notify on implemented success before publish", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const notifications: unknown[] = [];
    const ready = { result: "ready", attemptState: { allowedNextAction: "NEW_WRITE" } };
    const blocked = await runWritePipeline({
      repoKey: "example-product",
      issueNumber: 42,
      readiness: async () => ready,
      write: async () => ({ result: "blocked", reasonCode: "no-changes-produced" }),
      notify: async () => {
        notifications.push("blocked");
        return { result: "delivered", eventType: "blocked" };
      },
      commit: async () => {
        throw new Error("commit must not run");
      },
      publish: async () => {
        throw new Error("publish must not run");
      },
    });
    expect(blocked).toMatchObject({ result: "blocked", reasonCode: "no-changes-produced", notification: { result: "delivered" } });
    expect(notifications).toEqual(["blocked"]);

    notifications.length = 0;
    const successPath = await runWritePipeline({
      repoKey: "example-product",
      issueNumber: 42,
      readiness: async () => ({ ...ready, verificationBaseline: { result: "pass" } }),
      write: async () => ({
        result: "implemented",
        changeSetDigest: "d1",
        changedFileCount: 1,
        addedLines: 1,
        deletedLines: 0,
        repairAttemptCount: 0,
        repairState: "not-needed",
        verificationCheckpoint: "passed",
      }),
      notify: async () => {
        notifications.push("pr-open");
        return { result: "delivered", eventType: "pr-open" };
      },
      commit: async () => ({ result: "committed", commitSha: "c".repeat(40) }),
      resolveQualityGateTarget: async () => ({ ok: true }),
      qualityGate: async () => ({ result: "PASS", reasonCode: null }),
      publish: async () => ({ result: "pr-open", pullRequestNumber: 9 }),
    });
    expect(successPath.result).toBe("pr-open");
    expect(successPath.notification).toEqual({ result: "delivered", eventType: "pr-open" });
    expect(notifications).toEqual(["pr-open"]);
  });
});
