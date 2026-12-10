import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-stop-notice-"));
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

const DISCORD_AUTHORITY = { ok: true, authorityTransport: "discord" };

const REGISTRY = {
  repositories: [
    { repoKey: "bookshelf", identity: "kyamada1928/BookShelf", state: "ACTIVE", discordChannelId: "1000000000000000001" },
    { repoKey: "example-habit-tracker", identity: "kyamada1928/example-habit-tracker", state: "ACTIVE", discordChannelId: "1000000000000000010" },
  ],
};

function blockedEvent(overrides: Record<string, unknown> = {}) {
  return {
    repoKey: "example-habit-tracker",
    githubRepo: "kyamada1928/example-habit-tracker",
    repositoryName: "example-habit-tracker",
    issueNumber: 7,
    eventType: "blocked",
    claimRunId: "cbe10810-43b7-4d75-bd5f-d7456cb025a5",
    reasonCode: "repository-behind",
    humanRecovery: false,
    message: "Agent stopped\nRepository: example-habit-tracker\nIssue: #7\nState: blocked\nReason: repository-behind",
    ...overrides,
  };
}

type Sent = { channelId: string; card: { message: string; presentation: { blocks: Array<{ type: string; buttons: Array<Record<string, unknown>> }> } } };

function recorder() {
  const discord: Sent[] = [];
  const telegram: Array<{ message: string; presentation: unknown }> = [];
  return {
    discord,
    telegram,
    discordNotify: async (input: Sent) => {
      discord.push(input);
      return { ok: true, messageId: "1555000000000000001", reasonCode: null };
    },
    send: async (message: string, options: { presentation: unknown }) => {
      telegram.push({ message, presentation: options.presentation });
      return { provider: "telegram", messageId: "tg-1" };
    },
  };
}

const NOW = () => new Date("2026-10-02T03:19:57.000Z");

describe("Discord lifecycle stop notice", () => {
  it("sends a Japanese repository-behind notice to the repo's Fleet Discord channel", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const io = recorder();
    const result = await deliverTelegramNotification({
      stateRoot,
      event: blockedEvent(),
      authority: DISCORD_AUTHORITY,
      loadFleetRegistry: async () => REGISTRY,
      discordNotify: io.discordNotify,
      send: io.send,
      now: NOW,
    });

    expect(result.discordNotice).toEqual({ result: "delivered", reasonCode: null, channelId: "1000000000000000010", messageId: "1555000000000000001" });
    expect(io.discord).toHaveLength(1);
    expect(io.discord[0]?.channelId).toBe("1000000000000000010");
    const text = io.discord[0]?.card.message ?? "";
    expect(text).toContain("**⛔ Agentが停止しました**");
    expect(text).toContain("Repository: kyamada1928/example-habit-tracker");
    expect(text).toContain("Issue: #7");
    expect(text).toContain("Run: cbe10810-43b7-4d75-bd5f-d7456cb025a5");
    expect(text).toContain("状態: 停止中（`agent:blocked`）");
    expect(text).toContain("原因: 対象リポジトリのローカル main が origin より遅れています。");
    expect(text).toContain("詳細: reasonCode = `repository-behind`");
    expect(text).toContain("次にすること: 対象リポジトリのローカル main を origin に fast-forward（`git pull --ff-only`）");
    expect(text).toContain("日時: 2026-10-02 12:19 JST");
    expect(io.discord[0]?.card.presentation.blocks).toEqual([
      { type: "buttons", buttons: [{ label: "GitHub Issue", url: "https://github.com/kyamada1928/example-habit-tracker/issues/7" }] },
    ]);
  });

  it("titles verification failures and keeps the canonical reason code", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { renderLifecycleStopNotice } = await import("../scripts/human-decision-transport/discord-lifecycle-notice.mjs");
    const text = renderLifecycleStopNotice(blockedEvent({ eventType: "failed", reasonCode: "verification-failed" }), NOW());
    expect(text).toContain("**❌ 検証に失敗しました**");
    expect(text).toContain("状態: 失敗（`agent:failed`）");
    expect(text).toContain("詳細: reasonCode = `verification-failed`");
  });

  it("keeps Telegram as an ordinary, non-authoritative notification", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const io = recorder();
    const result = await deliverTelegramNotification({
      stateRoot,
      event: blockedEvent(),
      authority: DISCORD_AUTHORITY,
      loadFleetRegistry: async () => REGISTRY,
      discordNotify: io.discordNotify,
      send: io.send,
      now: NOW,
    });

    expect(result).toMatchObject({ result: "delivered", actionInteractionCreated: false, actionInteractionId: null, actionableTransport: null });
    expect(io.telegram).toHaveLength(1);
    expect(io.telegram[0]?.message).toBe(blockedEvent().message);
    expect(JSON.stringify(io.telegram[0]?.presentation)).not.toContain("ak:");
    await expect(fs.stat(path.join(stateRoot, "notifications", "actions"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never creates a Human Decision and sends the Discord notice once per event", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const io = recorder();
    const base = { stateRoot, event: blockedEvent(), authority: DISCORD_AUTHORITY, loadFleetRegistry: async () => REGISTRY, discordNotify: io.discordNotify, now: NOW };

    const failedTelegram = await deliverTelegramNotification({ ...base, send: async () => { throw new Error("telegram down"); } });
    const retried = await deliverTelegramNotification({ ...base, send: io.send });
    const resent = await deliverTelegramNotification({ ...base, send: io.send, resend: true });

    expect(failedTelegram).toMatchObject({ result: "delivery-failed", discordNotice: { result: "delivered" } });
    expect(retried).toMatchObject({ result: "delivered", discordNotice: { result: "already-delivered" } });
    expect(resent.discordNotice).toEqual({ result: "already-delivered", reasonCode: null });
    expect(io.discord).toHaveLength(1);
    expect((io.discord[0]?.card.presentation.blocks[0]?.buttons ?? []).every((button) => "url" in button && !("value" in button))).toBe(true);
    await expect(fs.stat(path.join(stateRoot, "notifications", "discord-deliveries"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(stateRoot, "notifications", "actions"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries a failed Discord notice on the next delivery attempt", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const io = recorder();
    const base = { stateRoot, event: blockedEvent(), authority: DISCORD_AUTHORITY, loadFleetRegistry: async () => REGISTRY, now: NOW };

    const first = await deliverTelegramNotification({ ...base, discordNotify: async () => ({ ok: false, reasonCode: "discord-send-failed" }), send: async () => { throw new Error("telegram down"); } });
    const second = await deliverTelegramNotification({ ...base, discordNotify: io.discordNotify, send: io.send });

    expect(first.discordNotice).toMatchObject({ result: "failed", reasonCode: "discord-send-failed" });
    expect(second.discordNotice).toMatchObject({ result: "delivered" });
    expect(io.discord).toHaveLength(1);
  });

  it("does not send a Discord notice when Telegram holds authority", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const io = recorder();
    const result = await deliverTelegramNotification({ stateRoot, event: blockedEvent(), loadFleetRegistry: async () => REGISTRY, discordNotify: io.discordNotify, send: io.send, now: NOW });

    expect(result.discordNotice).toEqual({ result: "skipped", reasonCode: "discord-not-authority" });
    expect(io.discord).toHaveLength(0);
    expect(io.telegram).toHaveLength(1);
  });

  it.each([
    ["unmapped repo", { repositories: [REGISTRY.repositories[0]] }, "repo-not-in-registry"],
    ["inactive repo", { repositories: [{ ...REGISTRY.repositories[1], state: "BLOCKED" }] }, "repo-not-active"],
    ["shared channel", { repositories: [REGISTRY.repositories[1], { ...REGISTRY.repositories[0], discordChannelId: "1000000000000000010" }] }, "discord-channel-shared"],
    ["identity mismatch", { repositories: [{ ...REGISTRY.repositories[1], identity: "someone/else" }] }, "repository-route-mismatch"],
  ])("fails closed without sending for %s", async (_label, registry, reasonCode) => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverDiscordLifecycleNotice } = await import("../scripts/human-decision-transport/discord-lifecycle-notice.mjs");
    const io = recorder();
    const result = await deliverDiscordLifecycleNotice({ event: blockedEvent(), authority: DISCORD_AUTHORITY, loadFleetRegistry: async () => registry, send: io.discordNotify, now: NOW });

    expect(result).toEqual({ result: "failed", reasonCode });
    expect(io.discord).toHaveLength(0);
  });

  it("leaves Recovery Decision events to the Discord decision ledger", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverDiscordLifecycleNotice, isLifecycleStopNotice } = await import("../scripts/human-decision-transport/discord-lifecycle-notice.mjs");
    const io = recorder();
    const recovery = blockedEvent({ humanRecovery: true, reasonCode: "no-changes-produced" });

    expect(isLifecycleStopNotice(recovery)).toBe(false);
    expect(isLifecycleStopNotice(blockedEvent({ eventType: "approval-needed" }))).toBe(false);
    expect(await deliverDiscordLifecycleNotice({ event: recovery, authority: DISCORD_AUTHORITY, loadFleetRegistry: async () => REGISTRY, send: io.discordNotify })).toEqual({ result: "not-applicable", reasonCode: null });
    expect(io.discord).toHaveLength(0);
  });
});
