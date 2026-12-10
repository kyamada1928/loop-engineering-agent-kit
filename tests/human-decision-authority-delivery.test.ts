import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.resetModules();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

const GUILD = "1000000000000000005";
const HUMAN = "1000000000000000004";
const CHANNEL = "1000000000000000008";
const DISCORD_DOC = { schemaVersion: 1, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };

type Json = Record<string, unknown>;

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-hd-authority-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fs.mkdir(stateRoot);
  return stateRoot;
}

async function writeAuthority(stateRoot: string, document: Json | string, mode = 0o600) {
  const file = path.join(stateRoot, "human-decision", "authority.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof document === "string" ? document : `${JSON.stringify(document)}\n`, { mode });
  await fs.chmod(file, mode);
  return file;
}

function approvalEvent(overrides: Json = {}) {
  return {
    repoKey: "bookshelf",
    githubRepo: "kyamada1928/BookShelf",
    repositoryName: "BookShelf",
    issueNumber: 15,
    issueTitle: "Add barcode import",
    eventType: "approval-needed",
    claimRunId: "read-1",
    approvalContextDigest: "d".repeat(64),
    message: "Repository: kyamada1928/BookShelf\nIssue: #15\nRead-only analysis finished; write approval needed.",
    ...overrides,
  };
}

async function authorityModule() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  return import("../scripts/human-decision-transport/authority-config.mjs");
}

describe("shared Human Decision authority file", () => {
  it("defaults to Telegram when absent and fails closed for bad permissions, symlinks, invalid JSON and extra keys", async () => {
    const { readHumanDecisionAuthorityFromStateRoot } = await authorityModule();
    const stateRoot = await tempState();
    expect(readHumanDecisionAuthorityFromStateRoot(stateRoot)).toMatchObject({ ok: true, authorityTransport: "telegram", source: "default" });
    expect(readHumanDecisionAuthorityFromStateRoot("relative/state")).toMatchObject({ ok: false });

    const file = await writeAuthority(stateRoot, DISCORD_DOC);
    expect(readHumanDecisionAuthorityFromStateRoot(stateRoot)).toMatchObject({ ok: true, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } });

    await fs.chmod(file, 0o644);
    expect(readHumanDecisionAuthorityFromStateRoot(stateRoot)).toMatchObject({ ok: false, reasonCode: "human-decision-authority-permissions" });

    await writeAuthority(stateRoot, "{not json");
    expect(readHumanDecisionAuthorityFromStateRoot(stateRoot)).toMatchObject({ ok: false });

    await writeAuthority(stateRoot, { ...DISCORD_DOC, telegram: { enabled: true } });
    expect(readHumanDecisionAuthorityFromStateRoot(stateRoot)).toMatchObject({ ok: false });

    const target = path.join(path.dirname(stateRoot), "elsewhere.json");
    await fs.writeFile(target, JSON.stringify(DISCORD_DOC), { mode: 0o600 });
    await fs.rm(file);
    await fs.symlink(target, file);
    expect(readHumanDecisionAuthorityFromStateRoot(stateRoot)).toMatchObject({ ok: false, reasonCode: "human-decision-authority-invalid" });
  });

  it("fails closed for both transports when a runtime config still carries a humanDecision block", async () => {
    const { authorityForRuntimeConfig, transportMayConsume } = await authorityModule();
    const stateRoot = await tempState();
    const relocated = authorityForRuntimeConfig({ stateRoot, humanDecision: { authorityTransport: "telegram" } });
    expect(relocated).toMatchObject({ ok: false, reasonCode: "human-decision-config-relocated" });
    expect(transportMayConsume(relocated, "telegram")).toBe(false);
    expect(transportMayConsume(relocated, "discord")).toBe(false);
    expect(authorityForRuntimeConfig({ stateRoot })).toMatchObject({ ok: true, authorityTransport: "telegram" });
  });
});

describe("authority-aware actionable delivery", () => {
  async function delivery() {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const notify = await import("../scripts/telegram-notify/delivery.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const bridge = await import("../scripts/telegram-actions/bridge.mjs");
    return { ...notify, ...bridge };
  }

  it("under Discord authority mints the canonical decision, hands it to the Discord ledger and sends nothing to Telegram", async () => {
    const m = await delivery();
    const stateRoot = await tempState();
    await writeAuthority(stateRoot, DISCORD_DOC);
    const telegramSend = vi.fn();
    const discordDeliver = vi.fn(async (_input: Json) => ({ deliveries: [{ result: "delivered" }] }));
    const first = await m.deliverTelegramNotification({ stateRoot, event: approvalEvent(), send: telegramSend, discordDeliver });
    expect(first).toMatchObject({ result: "minted-for-discord", actionableTransport: "discord", actionInteractionCreated: true, delivered: false });
    expect(telegramSend).not.toHaveBeenCalled();
    expect(discordDeliver).toHaveBeenCalledTimes(1);
    expect(discordDeliver.mock.calls[0]![0]).toMatchObject({ stateRoot, authority: { authorityTransport: "discord" }, decisionId: expect.stringMatching(/^hd_[a-f0-9]{40}$/) });
    const interactions = m.readActionInteractions(stateRoot);
    expect(interactions.map((i: Json) => (i.allowedActions as string[])[0]).sort()).toEqual(["answer", "decline", "defer", "approve"].sort());
    expect(interactions.every((i: Json) => (i.telegramMessageReference as Json).provider === "discord")).toBe(true);
    expect(interactions[0].decisionContext).toEqual({ title: "Add barcode import", summary: "Read-only analysis finished; write approval needed." });

    const again = await m.deliverTelegramNotification({ stateRoot, event: approvalEvent(), send: telegramSend, discordDeliver });
    expect(again).toMatchObject({ result: "already-delivered" });
    expect(m.readActionInteractions(stateRoot)).toHaveLength(4);
    expect(telegramSend).not.toHaveBeenCalled();
  });

  it("keeps the minted decision for the next reconcile when the immediate Discord delivery throws", async () => {
    const m = await delivery();
    const stateRoot = await tempState();
    await writeAuthority(stateRoot, DISCORD_DOC);
    const result = await m.deliverTelegramNotification({
      stateRoot,
      event: approvalEvent(),
      send: vi.fn(),
      discordDeliver: async () => {
        throw new Error("gateway down");
      },
    });
    expect(result).toMatchObject({ result: "minted-for-discord", reasonCode: "discord-delivery-deferred-to-reconcile" });
    expect(m.readActionInteractions(stateRoot).filter((i: Json) => i.state === "pending")).toHaveLength(4);
  });

  it("sends no actionable card to any transport when the authority is invalid", async () => {
    const m = await delivery();
    const stateRoot = await tempState();
    await writeAuthority(stateRoot, DISCORD_DOC, 0o644);
    const telegramSend = vi.fn();
    const discordDeliver = vi.fn();
    const result = await m.deliverTelegramNotification({ stateRoot, event: approvalEvent(), send: telegramSend, discordDeliver });
    expect(result).toMatchObject({ result: "delivery-blocked", reasonCode: "human-decision-authority-permissions", deliveryAttempted: false });
    expect(telegramSend).not.toHaveBeenCalled();
    expect(discordDeliver).not.toHaveBeenCalled();
    expect(m.readActionInteractions(stateRoot)).toEqual([]);
  });

  it("keeps the Telegram action card path unchanged under Telegram authority", async () => {
    const m = await delivery();
    const stateRoot = await tempState();
    const discordDeliver = vi.fn();
    const telegramSend = vi.fn(async () => ({ provider: "telegram", messageId: "tg-1" }));
    const result = await m.deliverTelegramNotification({ stateRoot, event: approvalEvent(), send: telegramSend, discordDeliver });
    expect(result).toMatchObject({ result: "delivered", actionableTransport: "telegram", actionInteractionCreated: true });
    expect(telegramSend).toHaveBeenCalledTimes(1);
    expect(discordDeliver).not.toHaveBeenCalled();
  });

  it("still delivers non-actionable notices on Telegram under Discord authority", async () => {
    const m = await delivery();
    const stateRoot = await tempState();
    await writeAuthority(stateRoot, DISCORD_DOC);
    const telegramSend = vi.fn(async () => ({ provider: "telegram", messageId: "tg-2" }));
    const discordDeliver = vi.fn();
    const result = await m.deliverTelegramNotification({ stateRoot, event: approvalEvent({ eventType: "blocked", claimRunId: "write-1" }), send: telegramSend, discordDeliver });
    expect(result).toMatchObject({ result: "delivered", actionInteractionCreated: false });
    expect(telegramSend).toHaveBeenCalledTimes(1);
    expect(discordDeliver).not.toHaveBeenCalled();
    expect(m.readActionInteractions(stateRoot)).toEqual([]);
  });
});

describe("audit wording and Discord card context", () => {
  it("records the approving transport for merges and never invents one for legacy interactions", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { mergedAuditText } = await import("../scripts/telegram-actions/bridge.mjs");
    expect(mergedAuditText({ approvalTransport: "Discord" })).toBe("Agent PR merged after human review via Discord.");
    expect(mergedAuditText({ approvalTransport: "Telegram" })).toBe("Agent PR merged after human review via Telegram.");
    expect(mergedAuditText({})).toBe("Agent PR merged after human review (approval transport not recorded).");
    expect(mergedAuditText({ approvalTransport: "Slack" })).toBe("Agent PR merged after human review (approval transport not recorded).");
  });

  it("bounds decision context and renders it on the Discord card without copying the event payload", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { decisionContextForEvent } = await import("../scripts/telegram-actions/bridge.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { buildDiscordDecisionCard } = await import("../scripts/human-decision-transport/cards.mjs");
    const context = decisionContextForEvent({ issueTitle: "T".repeat(500), message: `Repository: a/b\nIssue: #1\nPR: #2\n${"s".repeat(2000)}` });
    expect(context.title).toHaveLength(200);
    expect(context.summary).toHaveLength(900);
    expect(context.summary).not.toMatch(/Repository:|Issue:|PR:/);
    expect(decisionContextForEvent({})).toEqual({ title: null, summary: null });

    const card = buildDiscordDecisionCard({
      envelope: {
        decisionId: "hd_x",
        decisionType: "WRITE_APPROVAL",
        repository: "kyamada1928/BookShelf",
        repoKey: "bookshelf",
        subject: { issueNumber: 15, title: "Add barcode import", summary: "Read-only analysis finished." },
        actions: ["APPROVE", "DECLINE", "DEFER", "ANSWER"],
        audience: "decision",
      },
      actions: ["APPROVE", "DECLINE", "DEFER", "ANSWER"],
      tokens: { APPROVE: "a".repeat(32), DECLINE: "b".repeat(32), DEFER: "c".repeat(32), ANSWER: "e".repeat(32) },
      issueUrl: "https://github.com/kyamada1928/BookShelf/issues/15",
      answerAllowedUsers: [HUMAN],
    });
    expect(card.message).toContain("Repository: kyamada1928/BookShelf");
    expect(card.message).toContain("Decision: WRITE_APPROVAL");
    expect(card.message).toContain("Issue: #15");
    expect(card.message).toContain("Title: Add barcode import");
    expect(card.message).toContain("Summary: Read-only analysis finished.");
    expect(card.components.modal).toMatchObject({ callbackData: `ak:${"e".repeat(32)}`, allowedUsers: [HUMAN] });
    expect(card.components.blocks.at(-1).buttons).toEqual([{ label: "GitHub Issue", style: "link", url: "https://github.com/kyamada1928/BookShelf/issues/15" }]);
  });
});

describe("Discord card send with an ANSWER form", () => {
  const card = {
    message: "Repository: kyamada1928/BookShelf",
    presentation: { blocks: [{ type: "buttons", buttons: [{ label: "✅ 承認", value: `ak:${"a".repeat(32)}` }] }] },
    components: { reusable: true, blocks: [], modal: { title: "x", callbackData: `ak:${"e".repeat(32)}`, fields: [] } },
  };

  async function transport() {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    return import("../scripts/human-decision-transport/discord-transport.mjs");
  }

  // Verbatim reply recorded from a live synthetic SHADOW form card (OpenClaw gateway message.action).
  const LIVE_CHANNEL = "1000000000000000009";
  const liveReply = () => ({
    ok: true,
    result: {
      messageId: "1000000000000000011",
      channelId: LIVE_CHANNEL,
      receipt: {
        primaryPlatformMessageId: "1000000000000000011",
        platformMessageIds: ["1000000000000000011"],
        parts: [{ platformMessageId: "1000000000000000011", kind: "card", index: 0, raw: { channel: "discord", messageId: "1000000000000000011", channelId: LIVE_CHANNEL } }],
        sentAt: 1790522260812,
        raw: [{ channel: "discord", messageId: "1000000000000000011", channelId: LIVE_CHANNEL }],
      },
    },
    components: true,
  });

  it("parses only the verified gateway reply shape", async () => {
    const { parseDiscordComponentsSendResponse } = await transport();
    const parse = (reply: unknown, channelId = LIVE_CHANNEL) => parseDiscordComponentsSendResponse(typeof reply === "string" ? reply : `${JSON.stringify(reply, null, 2)}\n`, { channelId });
    expect(parse(liveReply())).toEqual({ ok: true, messageId: "1000000000000000011", reasonCode: null });
    expect(parse(liveReply(), CHANNEL)).toEqual({ ok: false, reasonCode: "discord-send-channel-mismatch" });
    expect(parse({ ...liveReply(), components: false })).toEqual({ ok: true, messageId: "1000000000000000011", reasonCode: "discord-components-not-applied" });
    const noReceipt = liveReply() as { result: Json };
    delete noReceipt.result.receipt;
    expect(parse(noReceipt)).toEqual({ ok: true, messageId: null, reasonCode: "discord-message-id-unavailable" });
    expect(parse({ ok: true, messageId: "1000000000000000011" })).toMatchObject({ ok: false, reasonCode: "discord-send-response-invalid" });
    expect(parse({ ...liveReply(), ok: false })).toMatchObject({ ok: false });
    expect(parse("not json")).toMatchObject({ ok: false, reasonCode: "discord-send-response-invalid" });
  });

  it("sends the component spec through the gateway message.action RPC", async () => {
    const { sendDiscordCard } = await transport();
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const spawnSync = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: `${JSON.stringify(liveReply(), null, 2)}\n` };
    };
    const result = sendDiscordCard({ channelId: LIVE_CHANNEL, card, env: { AGENT_KIT_OPENCLAW_BIN: "/bin/openclaw" }, spawnSync });
    expect(result).toEqual({ ok: true, messageId: "1000000000000000011", reasonCode: null, answerForm: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.slice(0, 3)).toEqual(["gateway", "call", "message.action"]);
    const params = JSON.parse(calls[0]!.args[calls[0]!.args.indexOf("--params") + 1]!);
    expect(params).toMatchObject({ channel: "discord", action: "send", params: { to: `channel:${LIVE_CHANNEL}`, message: card.message, components: card.components } });
    expect(params.idempotencyKey).toMatch(/^agent-kit-discord-[a-f0-9]{24}$/);
  });

  it("never posts a second card when the form card was sent but the reply cannot be trusted", async () => {
    const { sendDiscordCard } = await transport();
    const calls: string[][] = [];
    const spawnSync = (_cmd: string, args: string[]) => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ ...liveReply(), result: { ...liveReply().result, channelId: CHANNEL } }) };
    };
    expect(sendDiscordCard({ channelId: LIVE_CHANNEL, card, env: {}, spawnSync })).toEqual({ ok: false, messageId: null, reasonCode: "discord-send-channel-mismatch", answerForm: false });
    expect(calls).toHaveLength(1);
  });

  it("falls back to the presentation card (decision buttons, no form) when the RPC fails", async () => {
    const { sendDiscordCard } = await transport();
    const calls: string[][] = [];
    const spawnSync = (_cmd: string, args: string[]) => {
      calls.push(args);
      return calls.length === 1 ? { status: 1, stdout: "" } : { status: 0, stdout: JSON.stringify({ messageId: "1560000000000000010" }) };
    };
    const result = sendDiscordCard({ channelId: CHANNEL, card, env: {}, spawnSync });
    expect(result).toEqual({ ok: true, messageId: "1560000000000000010", reasonCode: null, answerForm: false });
    expect(calls[1]!.slice(0, 2)).toEqual(["message", "send"]);
    expect(calls[1]).toContain(JSON.stringify(card.presentation));
  });
});
