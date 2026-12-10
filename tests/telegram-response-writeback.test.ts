import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-m14-"));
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
    message: "safe notification",
  };
}

describe("M-14 response correlation state", () => {
  it("creates a pending interaction for delivered reply-capable notifications", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const result = await deliverTelegramNotification({
      stateRoot,
      event: event("approval-needed"),
      send: async () => ({ provider: "telegram", messageId: "tg-msg-1" }),
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });

    expect(result).toMatchObject({ result: "delivered", responseInteractionCreated: true });
    expect(result.interactionId).toMatch(/^ri_[a-f0-9]{64}$/);

    const file = path.join(
      stateRoot,
      "notifications",
      "responses",
      result.interactionId,
      "interaction.json",
    );
    const interaction = JSON.parse(await fs.readFile(file, "utf8"));
    expect(interaction).toMatchObject({
      state: "pending",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 15,
      notificationEventType: "approval-needed",
      telegramMessageReference: { provider: "telegram", messageId: "tg-msg-1" },
    });
    expect(JSON.stringify(interaction)).not.toContain("safe notification");
  });

  it("rejects unknown reply metadata and never accepts arbitrary issue routing", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { processTelegramResponse } = await import("../scripts/telegram-response/bridge.mjs");
    const stateRoot = await tempState();

    await expect(
      processTelegramResponse({
        stateRoot,
        inbound: { replyToMessageId: "missing", text: "M14-OK", fromBot: false },
        github: { listComments: async () => [], createComment: async () => ({ id: 1 }) },
      }),
    ).resolves.toMatchObject({
      result: "rejected",
      reasonCode: "unknown-interaction",
      githubWriteAttempted: false,
    });
  });
});

describe("M-14 inbound validation", () => {
  it("accepts bounded Japanese text and rejects empty oversized control and attachment input", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { validateHumanResponseText, validateInboundTelegramResponse } = await import("../scripts/telegram-response/input.mjs");

    expect(validateHumanResponseText("承認")).toBe("承認");
    expect(() => validateHumanResponseText("")).toThrow("empty");
    expect(() => validateHumanResponseText("x".repeat(4001))).toThrow("too long");
    expect(() => validateHumanResponseText("bad\u0000text")).toThrow("control");
    expect(() => validateInboundTelegramResponse({ replyToMessageId: "tg-msg-1", text: "ok", attachment: { type: "photo" } })).toThrow(
      "unsupported",
    );
  });

  it("CLI accepts only reply metadata and text", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { parseTelegramResponseArgs } = await import("../scripts/telegram-response/cli.mjs");
    expect(parseTelegramResponseArgs(["--reply-to-message-id", "tg-msg-1", "--text", "M14-OK"])).toEqual({
      inbound: { replyToMessageId: "tg-msg-1", text: "M14-OK", fromBot: false },
    });
    expect(() => parseTelegramResponseArgs(["--repo", "kyamada1928/BookShelf", "--reply-to-message-id", "tg-msg-1", "--text", "ok"])).toThrow(
      "Unsupported option",
    );
    expect(() => parseTelegramResponseArgs(["--issue", "15", "--reply-to-message-id", "tg-msg-1", "--text", "ok"])).toThrow(
      "Unsupported option",
    );
    expect(() => parseTelegramResponseArgs(["--gh-args", "label add", "--reply-to-message-id", "tg-msg-1", "--text", "ok"])).toThrow(
      "Unsupported option",
    );
  });
});

describe("M-14 GitHub canonical writeback", () => {
  it("does not write a Telegram response while reconciliation owns its interaction lock", async () => {
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireDurableArtifactLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createPendingResponseInteraction, interactionDir } = await import("../scripts/telegram-response/state.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { processTelegramResponse } = await import("../scripts/telegram-response/bridge.mjs");
    const stateRoot = await tempState();
    const interaction = createPendingResponseInteraction({
      stateRoot,
      event: event("approval-needed"),
      telegramMessageReference: { provider: "telegram", messageId: "tg-locked" },
      notificationDeliveryKey: "delivery-locked",
    });
    const artifact = path.join(interactionDir(stateRoot, interaction.interactionId), "interaction.json");
    const release = acquireDurableArtifactLock(artifact);
    const comments: unknown[] = [];
    try {
      await expect(processTelegramResponse({
        stateRoot,
        inbound: { replyToMessageId: "tg-locked", text: "承認", fromBot: false },
        github: { listComments: async () => [], createComment: async (comment: unknown) => { comments.push(comment); return { id: 1 }; } },
      })).resolves.toMatchObject({ result: "rejected", reasonCode: "interaction-busy", githubWriteAttempted: false });
    } finally {
      release();
    }
    expect(comments).toEqual([]);
  });

  it("writes exactly one fixed-wrapper comment to the correlated Issue and leaves labels and claims untouched", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createPendingResponseInteraction } = await import("../scripts/telegram-response/state.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { processTelegramResponse } = await import("../scripts/telegram-response/bridge.mjs");
    const stateRoot = await tempState();
    const interaction = createPendingResponseInteraction({
      stateRoot,
      event: event("approval-needed"),
      telegramMessageReference: { provider: "telegram", messageId: "tg-msg-1" },
      notificationDeliveryKey: "delivery-1",
      now: new Date("2026-07-29T00:00:00.000Z"),
    });
    const comments: Array<{ body: string; issueNumber: number }> = [];
    const github = {
      listComments: async () => comments.map((comment, id) => ({ id: id + 1, body: comment.body })),
      createComment: async ({ issueNumber, body }: { issueNumber: number; body: string }) => {
        comments.push({ issueNumber, body });
        return { id: comments.length };
      },
    };

    const first = await processTelegramResponse({
      stateRoot,
      inbound: { replyToMessageId: "tg-msg-1", text: "承認", fromBot: false },
      github,
      now: () => new Date("2026-07-29T00:01:00.000Z"),
    });
    const duplicate = await processTelegramResponse({
      stateRoot,
      inbound: { replyToMessageId: "tg-msg-1", text: "承認", fromBot: false },
      github,
    });

    expect(first).toMatchObject({
      result: "written",
      interactionId: interaction.interactionId,
      repoKey: "bookshelf",
      issueNumber: 15,
      responseAccepted: true,
      githubWriteAttempted: true,
      githubCommentCreated: true,
      deduplicated: false,
      interactionState: "consumed",
    });
    expect(duplicate).toMatchObject({ result: "already-consumed", githubCommentCreated: false, deduplicated: true });
    expect(comments).toHaveLength(1);
    expect(comments[0]?.issueNumber).toBe(15);
    expect(comments[0]?.body).toContain("<!-- agent-kit-human-response:");
    expect(comments[0]?.body).toContain("Human response via Telegram");
    expect(comments[0]?.body).toContain("> 承認");
    expect(JSON.stringify(first)).not.toContain("承認");
    await expect(fs.stat(path.join(stateRoot, "write-claims"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reconciles GitHub success followed by local state failure by marker without posting twice", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createPendingResponseInteraction } = await import("../scripts/telegram-response/state.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { processTelegramResponse } = await import("../scripts/telegram-response/bridge.mjs");
    const stateRoot = await tempState();
    createPendingResponseInteraction({
      stateRoot,
      event: event("failed"),
      telegramMessageReference: { provider: "telegram", messageId: "tg-msg-2" },
      notificationDeliveryKey: "delivery-2",
      now: new Date("2026-07-29T00:00:00.000Z"),
    });
    const comments: Array<{ body: string }> = [];
    let failMarkConsumed = true;

    const first = await processTelegramResponse({
      stateRoot,
      inbound: { replyToMessageId: "tg-msg-2", text: "停止", fromBot: false },
      github: {
        listComments: async () => comments.map((comment, id) => ({ id: id + 1, body: comment.body })),
        createComment: async ({ body }: { body: string }) => {
          comments.push({ body });
          return { id: comments.length };
        },
      },
      markConsumed: async () => {
        if (failMarkConsumed) throw new Error("state write failed");
      },
    });
    failMarkConsumed = false;
    const retry = await processTelegramResponse({
      stateRoot,
      inbound: { replyToMessageId: "tg-msg-2", text: "停止", fromBot: false },
      github: {
        listComments: async () => comments.map((comment, id) => ({ id: id + 1, body: comment.body })),
        createComment: async ({ body }: { body: string }) => {
          comments.push({ body });
          return { id: comments.length };
        },
      },
    });

    expect(first).toMatchObject({ result: "failed", reasonCode: "interaction-state-update-failed", githubCommentCreated: true });
    expect(retry).toMatchObject({ result: "reconciled", githubCommentCreated: false, deduplicated: true, interactionState: "consumed" });
    expect(comments).toHaveLength(1);
  });

  it("treats approve and stop words as comment text only", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { buildGitHubCommentBody } = await import("../scripts/telegram-response/github.mjs");
    for (const text of ["承認", "approve", "進めて", "停止", "reject"]) {
      const body = buildGitHubCommentBody({ responseId: `rid-${text.length}`, text });
      expect(body).toContain(`> ${text}`);
      expect(body).not.toMatch(/agent:write-approved|agent:implementing|agent:blocked|agent:failed/);
    }
  });
});
