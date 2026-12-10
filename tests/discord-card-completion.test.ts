import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.doUnmock("../scripts/human-decision-transport/openclaw-discord-inbound.mjs");
  vi.doUnmock("../scripts/telegram-response/openclaw-inbound.mjs");
  vi.resetModules();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

const GUILD = "1000000000000000005";
const HUMAN = "1000000000000000004";
const OTHER_USER = "1111111111111111111";
const CH_BOOKSHELF = "1000000000000000008";
const CH_IDEA = "1000000000000000009";
const TTL_MS = 30 * 60 * 1000;
const NOW = new Date("2026-09-28T15:19:39.000Z");

const DISCORD_AUTHORITY = { ok: true, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };

type Json = Record<string, unknown>;
type Card = { message: string; presentation: { blocks: Array<{ buttons: Array<{ label: string; value?: string }> }> } };
type Component = { type: number; isV2?: boolean; serialize: () => { type: number; components?: Array<Json> } };
type Edit = { text?: string; components?: Component[] };
type Ack = { text: string; ephemeral?: boolean };

function repoEntry(repoKey: string, repo: string, channelId: string) {
  return {
    repoKey,
    owner: "kyamada1928",
    repo,
    identity: `kyamada1928/${repo}`,
    local: { path: `/tmp/${repo}`, realPath: `/tmp/${repo}` },
    defaultBranch: "main",
    state: "ACTIVE",
    discoveredAt: "2026-01-01T00:00:00.000Z",
    activatedAt: "2026-01-01T00:00:00.000Z",
    lastHealthCheckAt: null,
    reasonCode: null,
    discordChannelId: channelId,
  };
}

const REGISTRY = {
  schemaVersion: 1,
  repositories: [repoEntry("bookshelf", "BookShelf", CH_BOOKSHELF), repoEntry("idea-foundry", "idea-foundry", CH_IDEA)],
};

async function completionModule() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  return await import("../scripts/human-decision-transport/card-completion.mjs");
}

function serialized(components: Component[] | undefined) {
  return (components ?? []).map((component) => component.serialize());
}

function componentTypes(node: unknown, out: number[] = []): number[] {
  if (Array.isArray(node)) {
    for (const item of node) componentTypes(item, out);
  } else if (node && typeof node === "object") {
    const record = node as Json;
    if (typeof record.type === "number") out.push(record.type);
    if (record.components) componentTypes(record.components, out);
    if (record.accessory) componentTypes(record.accessory, out);
  }
  return out;
}

function expectNonActionable(edit: Edit | undefined) {
  expect(edit?.text).toBeUndefined();
  const body = serialized(edit?.components);
  expect(body).toHaveLength(1);
  expect(edit?.components?.[0]?.isV2).toBe(true);
  // 17 = container, 10 = text display; 1 = action row and 2 = button must be gone.
  expect(componentTypes(body)).toEqual([17, 10]);
  return String((body[0]?.components?.[0] as Json | undefined)?.content ?? "");
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(root, file)] = await fs.readFile(file, "utf8");
  }
  return out;
}

const LABEL_TO_ACTION: Record<string, string> = { "✅ 実装を承認": "approve", "❌ 却下": "decline", "⏸ 保留": "defer" };

function tokensFromCard(card: Card): Record<string, string> {
  const out: Record<string, string> = {};
  for (const button of card.presentation.blocks[0]?.buttons ?? []) {
    if (button.value) out[LABEL_TO_ACTION[button.label] ?? button.label] = button.value.slice(3);
  }
  return out;
}

async function ledgerSetup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-card-completion-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fs.mkdir(stateRoot);
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const bridge = await import("../scripts/telegram-actions/bridge.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const delivery = await import("../scripts/human-decision-transport/discord-delivery.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const authority = await import("../scripts/human-decision-transport/discord-authority.mjs");
  for (const action of ["approve", "decline", "answer", "defer"]) {
    bridge.createActionInteraction({
      stateRoot,
      event: {
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issueNumber: 77,
        eventType: "approval-needed",
        claimRunId: "read-77",
        approvalContextDigest: "ctx-77",
        message: "Write approval",
      },
      telegramMessageReference: { provider: "telegram", messageId: "900" },
      allowedActions: [action],
    });
  }
  const labels = ["agent:analyzed"];
  const transitions: string[] = [];
  const comments: string[] = [];
  const github = {
    getIssue: async () => ({ number: 77, state: "OPEN", labels, body: "x" }),
    readOnlyClaim: async () => ({ state: "analyzed", approvalContextDigest: "ctx-77" }),
    writeClaimExists: async () => false,
    transitionLabels: async ({ remove, add }: { remove: string; add: string }) => {
      transitions.push(`${remove}->${add}`);
      labels.splice(labels.indexOf(remove), 1, add);
    },
    listComments: async () => comments.map((body) => ({ body })),
    createComment: async ({ body }: { body: string }) => {
      comments.push(body);
      return { id: comments.length };
    },
  };
  const sent: Card[] = [];
  await delivery.reconcileDiscordDeliveries({
    stateRoot,
    authority: DISCORD_AUTHORITY,
    registry: REGISTRY,
    componentTtlMs: TTL_MS,
    now: () => NOW,
    send: async ({ card }: { card: Card }) => {
      sent.push(card);
      return { ok: true, messageId: String(5000 + sent.length) };
    },
  });
  const tokens = tokensFromCard(sent[0]!);
  const click = (token: string, overrides: Json = {}) =>
    authority.handleDiscordAuthoritativeInteraction({
      context: {
        channel: "discord",
        guildId: GUILD,
        senderId: HUMAN,
        conversationId: `channel:${CH_BOOKSHELF}`,
        interactionId: `ix-${token.slice(0, 8)}-${Math.random()}`,
        interaction: { data: `ak:${token}`, namespace: "ak", payload: token, messageId: "5001" },
        ...overrides,
      },
      authority: DISCORD_AUTHORITY,
      stateRoot,
      registry: REGISTRY,
      consumeOptions: { github, answerGithub: github },
      now: () => NOW,
    });
  return { stateRoot, sent, tokens, click, transitions };
}

async function loadPlugin(pluginConfig: Json = {}) {
  const interactive: Array<{ channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }> = [];
  const logs: string[] = [];
  // @ts-expect-error Runtime OpenClaw plugin is plain JS.
  const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
  plugin.default({
    pluginConfig,
    config: {},
    logger: { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) },
    on: () => {},
    registerHook: () => {},
    registerInteractiveHandler: (registration: { channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }) => {
      interactive.push(registration);
    },
  });
  const handlerFor = (channel: string, namespace: string) => {
    const found = interactive.find((item) => item.channel === channel && item.namespace === namespace);
    if (!found) throw new Error(`${channel} ${namespace} handler missing`);
    return found.handler;
  };
  return { logs, handlerFor };
}

function discordContext(data: string, respond: Json, conversation = CH_BOOKSHELF) {
  const namespace = data.split(":")[0] ?? "";
  return {
    channel: "discord",
    guildId: GUILD,
    senderId: HUMAN,
    conversationId: `channel:${conversation}`,
    interactionId: `ix-${namespace}`,
    interaction: { data, namespace, payload: data.slice(namespace.length + 1), messageId: "1000000000000000014" },
    respond,
  };
}

function recordingRespond(options: { failEdit?: boolean } = {}) {
  const calls: string[] = [];
  const followUps: Ack[] = [];
  const edits: Edit[] = [];
  const replies: Ack[] = [];
  return {
    calls,
    followUps,
    edits,
    replies,
    respond: {
      followUp: async (ack: Ack) => {
        calls.push("followUp");
        followUps.push(ack);
      },
      editMessage: async (edit: Edit) => {
        calls.push("editMessage");
        if (options.failEdit) throw new Error("Unknown Message");
        edits.push(edit);
      },
      reply: async (ack: Ack) => {
        calls.push("reply");
        replies.push(ack);
      },
    },
  };
}

function mockDiscordInbound(result: Json) {
  const handle = vi.fn(async () => result);
  vi.doMock("../scripts/human-decision-transport/openclaw-discord-inbound.mjs", () => ({ handleOpenClawDiscordInteractive: handle }));
  return handle;
}

describe("Discord card completion on the canonical ledger", () => {
  it("APPROVE makes the source card non-actionable and shows APPROVED", async () => {
    const { discordCardCompletion, discordCompletionComponents } = await completionModule();
    const t = await ledgerSetup();
    const context = { interaction: { data: `ak:${t.tokens.approve}` } };
    const result = await t.click(t.tokens.approve!);
    expect(result).toMatchObject({ result: "approved", consumed: true, subject: { repository: "kyamada1928/BookShelf", issueNumber: 77, pullRequestNumber: null } });
    const completion = discordCardCompletion({ result, context, now: () => NOW });
    expect(completion).toEqual({ status: "✅ APPROVED", text: "**✅ 承認済み**\nkyamada1928/BookShelf · Issue #77\nDiscord で記録 · 2026-09-29 00:19 JST" });
    const text = expectNonActionable({ components: discordCompletionComponents(completion!.text) });
    expect(text).toContain("✅ 承認済み");
    expect(text).not.toContain(t.tokens.approve!);
  });

  it("REJECT (decline) shows REJECTED", async () => {
    const { discordCardCompletion } = await completionModule();
    const t = await ledgerSetup();
    const result = await t.click(t.tokens.decline!);
    expect(result).toMatchObject({ result: "declined", consumed: true });
    expect(discordCardCompletion({ result, context: {}, now: () => NOW })?.status).toBe("❌ REJECTED");
  });

  it("DEFER shows DEFERRED", async () => {
    const { discordCardCompletion } = await completionModule();
    const t = await ledgerSetup();
    const result = await t.click(t.tokens.defer!);
    expect(result).toMatchObject({ result: "deferred", consumed: true });
    expect(discordCardCompletion({ result, context: {}, now: () => NOW })?.status).toBe("⏸ DEFERRED");
  });

  it("a duplicate click or a click on an already processed card never re-consumes and only shows ALREADY PROCESSED", async () => {
    const { discordCardCompletion } = await completionModule();
    const t = await ledgerSetup();
    expect(await t.click(t.tokens.approve!)).toMatchObject({ result: "approved", consumed: true });
    const canonicalBefore = await snapshotTree(path.join(t.stateRoot, "notifications", "actions"));
    for (const token of [t.tokens.approve!, t.tokens.decline!, t.tokens.defer!]) {
      const again = await t.click(token);
      expect(again).toMatchObject({ result: "already-consumed", consumed: false, mutated: false });
      expect(discordCardCompletion({ result: again, context: {}, now: () => NOW })?.status).toBe("✔️ ALREADY PROCESSED");
    }
    expect(await snapshotTree(path.join(t.stateRoot, "notifications", "actions"))).toEqual(canonicalBefore);
    expect(t.transitions).toEqual(["agent:analyzed->agent:write-approved"]);
  });

  it("leaves the card untouched for rejected clicks (unauthorized user, wrong channel)", async () => {
    const { discordCardCompletion } = await completionModule();
    const t = await ledgerSetup();
    const unauthorized = await t.click(t.tokens.approve!, { senderId: OTHER_USER });
    expect(unauthorized).toMatchObject({ result: "rejected", reasonCode: "sender-not-allowed" });
    expect(discordCardCompletion({ result: unauthorized, context: {} })).toBeNull();
    const wrongChannel = await t.click(t.tokens.approve!, { conversationId: `channel:${CH_IDEA}` });
    expect(wrongChannel).toMatchObject({ reasonCode: "wrong-channel" });
    expect(discordCardCompletion({ result: wrongChannel, context: {} })).toBeNull();
  });

  it("keeps ANSWER non-terminal: answer results never complete the card", async () => {
    const { discordCardCompletion } = await completionModule();
    for (const result of ["answer-written", "answer-reconciled", "answer-session-created"]) {
      expect(discordCardCompletion({ result: { handled: true, result, consumed: true, mutated: true }, context: {} })).toBeNull();
    }
  });
});

describe("Discord card completion in the OpenClaw plugin", () => {
  it("keeps the ephemeral ACK and then rewrites the source card for APPROVE / REJECT / DEFER / MERGE", async () => {
    const cases: Array<[Json, string, string, string]> = [
      [{ result: "approved" }, "✅ APPROVED", "✅ 承認済み", "✅ 承認しました。実装開始要求を受け付けました。"],
      [{ result: "declined" }, "❌ REJECTED", "❌ 却下済み", "❌ 却下しました。実装は開始しません。"],
      [{ result: "deferred" }, "⏸ DEFERRED", "⏸ 保留中", "⏸ 保留しました。自動では再開されません。"],
      [{ result: "merged", subject: { repository: "kyamada1928/BookShelf", issueNumber: 57, pullRequestNumber: 58 } }, "✅ MERGED", "✅ マージ済み", "✅ マージしました。"],
    ];
    for (const [extra, status, label, ack] of cases) {
      vi.resetModules();
      const handle = mockDiscordInbound({ handled: true, consumed: true, mutated: true, reasonCode: null, ack: "ack-text", ...extra });
      const { logs, handlerFor } = await loadPlugin();
      const r = recordingRespond();
      expect(await handlerFor("discord", "ak")(discordContext(`ak:tok-${"a".repeat(16)}`, r.respond))).toEqual({ handled: true });
      expect(handle).toHaveBeenCalledTimes(1);
      expect(r.calls).toEqual(["followUp", "editMessage"]);
      expect(r.followUps).toEqual([{ text: ack, ephemeral: true }]);
      expect(r.replies).toEqual([]);
      const text = expectNonActionable(r.edits[0]);
      expect(text).toContain(label);
      if (status === "✅ MERGED") expect(text).toContain("kyamada1928/BookShelf · Issue #57 · PR #58");
      expect(logs).toContain(`agent-kit discord card completed status=${status}`);
    }
  });

  it("completes idea-foundry Product and Issue Ready cards from the recorded action", async () => {
    const cases: Array<[string, string, string, string]> = [
      ["m8:v1:approve:DEC-PV1-006-PRODUCT-001", "✅ 承認済み", "判断ID: DEC-PV1-006-PRODUCT-001", "✅ 承認しました。"],
      ["m8:v1:reject:DEC-PV1-006-PRODUCT-001", "❌ 却下済み", "判断ID: DEC-PV1-006-PRODUCT-001", "❌ 却下しました。"],
      ["m8:v1:defer:DEC-PV1-006-PRODUCT-001", "⏸ 保留中", "判断ID: DEC-PV1-006-PRODUCT-001", "⏸ 保留しました。"],
      ["pv1:issue:ready:production-v1-20260824-005", "✅ Issue作成承認済み", "Run: production-v1-20260824-005", "✅ Issue作成を承認しました。"],
      ["m8:v1:approve:DEC-OPR-bookshelf-stalled", "✅ 復旧承認済み", "判断ID: DEC-OPR-bookshelf-stalled", "♻️ 復旧を承認しました。復旧の再照合を1回実行します。"],
      ["m8:v1:approve:DEC-CFB-IDEA-2026-002-7-AC3", "✅ 次へ進むことを承認済み", "判断ID: DEC-CFB-IDEA-2026-002-7-AC3", "✅ 承認しました。次の改善候補へ進みます。"],
    ];
    for (const [data, status, identity, ack] of cases) {
      vi.resetModules();
      mockDiscordInbound({ handled: true, result: "idea-foundry-decision-written", reasonCode: "m8-decision-written", consumed: true, mutated: true, ack: "Recorded" });
      const { handlerFor } = await loadPlugin();
      const r = recordingRespond();
      await handlerFor("discord", data.split(":")[0]!)(discordContext(data, r.respond, CH_IDEA));
      expect(r.followUps).toEqual([{ text: ack, ephemeral: true }]);
      const text = expectNonActionable(r.edits[0]);
      expect(text).toContain(status);
      expect(text).toContain(identity);
    }
  });

  it("a failed card update never changes the decision result: consume once, ACK kept, warning logged", async () => {
    const handle = mockDiscordInbound({ handled: true, result: "deferred", consumed: true, mutated: true, reasonCode: null, ack: "⏸ Deferred — parked; no automatic resume" });
    const { logs, handlerFor } = await loadPlugin();
    const r = recordingRespond({ failEdit: true });
    expect(await handlerFor("discord", "ak")(discordContext(`ak:tok-${"d".repeat(16)}`, r.respond))).toEqual({ handled: true });
    expect(handle).toHaveBeenCalledTimes(1);
    expect(r.calls).toEqual(["followUp", "editMessage"]);
    expect(r.followUps).toEqual([{ text: "⏸ 保留しました。自動では再開されません。", ephemeral: true }]);
    expect(logs).toContain("agent-kit discord interaction kind=component result=deferred mutated=true");
    expect(logs).toContain("agent-kit discord card completion update failed");
    expect(logs.some((line) => line.startsWith("agent-kit discord card completed"))).toBe(false);
  });

  it("warns instead of throwing when editMessage is unavailable", async () => {
    mockDiscordInbound({ handled: true, result: "approved", consumed: true, mutated: true, ack: "ok" });
    const { logs, handlerFor } = await loadPlugin();
    const followUps: Ack[] = [];
    const context = discordContext(`ak:tok-${"e".repeat(16)}`, { followUp: async (ack: Ack) => { followUps.push(ack); } });
    expect(await handlerFor("discord", "ak")(context)).toEqual({ handled: true });
    expect(followUps).toHaveLength(1);
    expect(logs).toContain("agent-kit discord card completion unavailable");
  });

  it("does not touch the card for rejected, stale or already-answered interactions", async () => {
    for (const result of [
      { handled: true, result: "rejected", reasonCode: "sender-not-allowed", consumed: false, mutated: false, ack: "Rejected" },
      { handled: true, result: "rejected", reasonCode: "stale-delivery", consumed: false, mutated: false, ack: "replaced" },
      { handled: true, result: "answer-written", consumed: true, mutated: true, ack: "📝" },
    ]) {
      vi.resetModules();
      mockDiscordInbound(result);
      const { handlerFor } = await loadPlugin();
      const r = recordingRespond();
      await handlerFor("discord", "ak")(discordContext(`ak:tok-${"r".repeat(16)}`, r.respond));
      expect(r.calls).toEqual(["followUp"]);
    }
  });

  it("does not touch the card for SHADOW / NOT_AUTHORITATIVE Discord interactions", async () => {
    const { logs, handlerFor } = await loadPlugin();
    for (const data of [`ak:shadow-${"s".repeat(16)}`, "m8:v1:defer:DEC-PV1-006-PRODUCT-001", "pv1:issue:ready:production-v1-20260824-005"]) {
      const r = recordingRespond();
      await handlerFor("discord", data.split(":")[0]!)(discordContext(data, r.respond));
      expect(r.calls).toEqual(["followUp"]);
      expect(r.followUps[0]?.text).toMatch(/SHADOW \/ NOT_AUTHORITATIVE/);
    }
    expect(logs.some((line) => line.includes("card complet"))).toBe(false);
  });

  it("leaves the Telegram callback path unchanged", async () => {
    vi.doMock("../scripts/telegram-response/openclaw-inbound.mjs", async (importOriginal) => ({
      ...(await importOriginal<Json>()),
      handleOpenClawTelegramCallback: async () => ({ handled: true, reasonCode: "approved", result: { result: "approved" } }),
    }));
    const { handlerFor } = await loadPlugin({ runtimeConfigPath: "/nonexistent/runtime.json" });
    const edits: unknown[] = [];
    const replies: unknown[] = [];
    await handlerFor("telegram", "ak")({
      senderId: "8520155225",
      callback: { data: `ak:tok-${"t".repeat(16)}`, namespace: "ak", payload: `tok-${"t".repeat(16)}`, messageId: "572" },
      respond: {
        editMessage: async (edit: unknown) => { edits.push(edit); },
        reply: async (ack: unknown) => { replies.push(ack); },
        clearButtons: async () => { edits.push("clear"); },
      },
    });
    expect(edits[0]).toEqual({ text: "承認済み\n実装開始要求を受け付けました。", buttons: [] });
    expect(JSON.stringify(edits)).not.toContain("components");
  });
});

describe("Discord completion components", () => {
  it("is one Components V2 container with a single text display and a fresh payload per serialize", async () => {
    const { discordCompletionComponents } = await completionModule();
    const [component] = discordCompletionComponents("**⏸ DEFERRED**");
    expect(component).toMatchObject({ type: 17, isV2: true });
    const first = component.serialize();
    expect(first).toEqual({ type: 17, components: [{ type: 10, content: "**⏸ DEFERRED**" }] });
    first.components[0].content = "mutated";
    expect(component.serialize().components[0].content).toBe("**⏸ DEFERRED**");
  });

  it("never renders an opaque ak: token into the result card", async () => {
    const { discordCardCompletion } = await completionModule();
    const secret = `ak:secret-${"z".repeat(20)}`;
    for (const result of ["approved", "already-consumed"]) {
      const completion = discordCardCompletion({ result: { handled: true, result, consumed: result === "approved" }, context: { interaction: { data: secret } } });
      expect(completion?.text).toBeDefined();
      expect(completion?.text).not.toContain("secret-");
    }
  });
});
