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
const OTHER_USER = "1111111111111111111";
const CH_BOOKSHELF = "1000000000000000008";
const CH_IDEA = "1000000000000000009";
const TTL_MS = 30 * 60 * 1000;

const DISCORD_AUTHORITY = { ok: true, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };
const TELEGRAM_AUTHORITY = { ok: true, authorityTransport: "telegram", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };

type Card = { message: string; presentation: { blocks: Array<{ buttons: Array<{ label: string; value?: string; url?: string }> }> } };
type Sent = { channelId: string; card: Card };
type Json = Record<string, unknown>;
type CanonicalAction = "approve" | "decline" | "answer" | "defer";
type CanonicalInteraction = Json & { token: string; tokenDigest: string };

function repoEntry(repoKey: string, repo: string, channelId: string | null, state = "ACTIVE") {
  return {
    repoKey,
    owner: "kyamada1928",
    repo,
    identity: `kyamada1928/${repo}`,
    local: { path: `/tmp/${repo}`, realPath: `/tmp/${repo}` },
    defaultBranch: "main",
    state,
    discoveredAt: "2026-01-01T00:00:00.000Z",
    activatedAt: "2026-01-01T00:00:00.000Z",
    lastHealthCheckAt: null,
    reasonCode: null,
    ...(channelId ? { discordChannelId: channelId } : {}),
  };
}

function registry(overrides: { bookshelfChannel?: string | null; ideaChannel?: string | null } = {}) {
  return {
    schemaVersion: 1,
    repositories: [
      repoEntry("bookshelf", "BookShelf", overrides.bookshelfChannel === undefined ? CH_BOOKSHELF : overrides.bookshelfChannel),
      repoEntry("idea-foundry", "idea-foundry", overrides.ideaChannel === undefined ? CH_IDEA : overrides.ideaChannel),
    ],
  };
}

function writeEvent(overrides: Json = {}) {
  return {
    repoKey: "bookshelf",
    githubRepo: "kyamada1928/BookShelf",
    issueNumber: 77,
    eventType: "approval-needed",
    claimRunId: "read-77",
    approvalContextDigest: "ctx-77",
    message: "Write approval",
    ...overrides,
  };
}

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-discord-authority-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fs.mkdir(stateRoot);
  return stateRoot;
}

async function modules() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const bridge = await import("../scripts/telegram-actions/bridge.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const delivery = await import("../scripts/human-decision-transport/discord-delivery.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const authority = await import("../scripts/human-decision-transport/discord-authority.mjs");
  return { ...bridge, ...delivery, ...authority };
}

function fakeGithub(initialLabels = ["agent:analyzed"]) {
  const labels = [...initialLabels];
  const transitions: string[] = [];
  const comments: string[] = [];
  return {
    labels,
    transitions,
    comments,
    client: {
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
    },
  };
}

const LABEL_TO_ACTION: Record<string, string> = {
  "✅ 承認": "approve",
  "✅ 実装を承認": "approve",
  "❌ 却下": "decline",
  "⏸ 保留": "defer",
  "✅ マージ": "merge",
  "🔁 再分析": "reanalyze",
  "⏹ 停止": "stop",
};

function tokensFromCard(card: Card): Record<string, string> {
  const out: Record<string, string> = {};
  for (const button of card.presentation.blocks[0]?.buttons ?? []) {
    if (!button.value) continue;
    out[LABEL_TO_ACTION[button.label] ?? button.label] = button.value.slice(3);
  }
  return out;
}

async function setup(options: { authority?: Json } = {}) {
  const m = await modules();
  const stateRoot = await tempState();
  const createCanonical = (action: string): CanonicalInteraction => m.createActionInteraction({
    stateRoot,
    event: writeEvent(),
    telegramMessageReference: { provider: "telegram", messageId: "900" },
    allowedActions: [action],
  });
  const canonical: Record<CanonicalAction, CanonicalInteraction> = {
    approve: createCanonical("approve"),
    decline: createCanonical("decline"),
    answer: createCanonical("answer"),
    defer: createCanonical("defer"),
  };
  let clock = new Date("2026-09-27T12:00:00.000Z");
  const sent: Sent[] = [];
  let messageSeq = 5000;
  const send = async ({ channelId, card }: Sent) => {
    sent.push({ channelId, card });
    messageSeq += 1;
    return { ok: true, messageId: String(messageSeq) };
  };
  const github = fakeGithub();
  const auth = options.authority ?? DISCORD_AUTHORITY;
  const reconcile = (extra: Json = {}) =>
    m.reconcileDiscordDeliveries({ stateRoot, authority: auth, registry: registry(), componentTtlMs: TTL_MS, now: () => clock, send, ...extra });
  const click = (token: string, overrides: Json = {}) =>
    m.handleDiscordAuthoritativeInteraction({
      context: {
        channel: "discord",
        guildId: GUILD,
        senderId: HUMAN,
        conversationId: `channel:${CH_BOOKSHELF}`,
        interactionId: `ix-${token.slice(0, 8)}-${Math.random()}`,
        interaction: { data: `ak:${token}`, namespace: "ak", payload: token, messageId: "5001" },
        ...overrides,
      },
      authority: overrides.authority ?? auth,
      stateRoot,
      registry: overrides.registry ?? registry(),
      consumeOptions: { github: github.client, answerGithub: github.client },
      ideaFoundry: overrides.ideaFoundry,
      now: () => clock,
    });
  const canonicalState = (action: CanonicalAction) =>
    m.readActionInteractionByDigest({ stateRoot, tokenDigest: canonical[action].tokenDigest })?.state;
  return {
    m,
    stateRoot,
    canonical,
    sent,
    github,
    reconcile,
    click,
    canonicalState,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    decisionId: () => m.decisionIdForInteraction(canonical.approve),
  };
}

describe("Discord authoritative consume path", () => {
  it("J1: Discord APPROVE consumes once and a duplicate click is idempotent", async () => {
    const t = await setup();
    const delivered = await t.reconcile();
    expect(delivered.deliveries).toEqual([expect.objectContaining({ result: "delivered", deliveryAttempt: 1 })]);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.channelId).toBe(CH_BOOKSHELF);
    const tokens = tokensFromCard(t.sent[0]!.card);
    expect(Object.keys(tokens).sort()).toEqual(["approve", "decline", "defer"]);
    const first = await t.click(tokens.approve!);
    expect(first).toMatchObject({ result: "approved", consumed: true, mutated: true });
    expect(t.canonicalState("approve")).toBe("consumed");
    const second = await t.click(tokens.approve!);
    expect(second).toMatchObject({ result: "already-consumed", consumed: false, mutated: false });
    expect(t.github.transitions).toEqual(["agent:analyzed->agent:write-approved"]);
    expect(t.github.comments.join("\n")).toContain("approved via Discord");
  });

  it("J2: Discord REJECT (decline) consumes once", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    expect(await t.click(tokens.decline!)).toMatchObject({ result: "declined", consumed: true });
    expect(await t.click(tokens.decline!)).toMatchObject({ result: "already-consumed", mutated: false });
    expect(t.github.transitions).toEqual(["agent:analyzed->agent:blocked"]);
  });

  it("J3: Discord DEFER keeps canonical DEFER semantics and transport redelivery never wakes it", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    expect(await t.click(tokens.defer!)).toMatchObject({ result: "deferred", consumed: true });
    expect(t.canonicalState("defer")).toBe("deferred");
    expect(t.canonicalState("approve")).toBe("superseded");
    expect(t.github.transitions).toEqual([]);
    t.advance(TTL_MS * 3);
    const later = await t.reconcile();
    expect(later.deliveries).toEqual([]);
    expect(t.sent).toHaveLength(1);
    expect(await t.click(tokens.approve!)).toMatchObject({ mutated: false, consumed: false });
    expect(t.canonicalState("approve")).toBe("superseded");
  });

  it("J5/J6: unauthorized user and wrong guild are rejected without mutation", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    expect(await t.click(tokens.approve!, { senderId: OTHER_USER })).toMatchObject({ result: "rejected", reasonCode: "sender-not-allowed", mutated: false });
    expect(await t.click(tokens.approve!, { guildId: "1999999999999999999" })).toMatchObject({ result: "rejected", reasonCode: "wrong-guild", mutated: false });
    expect(t.canonicalState("approve")).toBe("pending");
    expect(t.github.transitions).toEqual([]);
  });

  it("J7: a click from another repository's channel or an unrouted channel is rejected", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    expect(await t.click(tokens.approve!, { conversationId: `channel:${CH_IDEA}` })).toMatchObject({ reasonCode: "wrong-channel", mutated: false });
    expect(await t.click(tokens.approve!, { conversationId: "channel:1777777777777777777" })).toMatchObject({ reasonCode: "wrong-channel", mutated: false });
    expect(t.canonicalState("approve")).toBe("pending");
  });

  it("J8: shared or missing Fleet routes fail closed for delivery and consume", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    const shared = registry({ ideaChannel: CH_BOOKSHELF });
    expect(await t.click(tokens.approve!, { registry: shared })).toMatchObject({ reasonCode: "discord-channel-shared", mutated: false });
    const missing = registry({ bookshelfChannel: null });
    expect(await t.click(tokens.approve!, { registry: missing })).toMatchObject({ reasonCode: "wrong-channel", mutated: false });
    expect(t.canonicalState("approve")).toBe("pending");

    const fresh = await setup();
    const blocked = await fresh.m.reconcileDiscordDeliveries({
      stateRoot: fresh.stateRoot,
      authority: DISCORD_AUTHORITY,
      registry: registry({ bookshelfChannel: null }),
      componentTtlMs: TTL_MS,
      send: async () => ({ ok: true, messageId: "1" }),
    });
    expect(blocked.deliveries).toEqual([expect.objectContaining({ result: "blocked", reasonCode: "discord-channel-unmapped" })]);
  });

});

describe("idea-foundry Product / Issue Ready decisions on Discord", () => {
  const IF_MESSAGE = "1560000000000000001";
  const ifContext = (data: string, extra: Json = {}) => ({
    conversationId: `channel:${CH_IDEA}`,
    interaction: { data, namespace: data.split(":")[0], payload: data.slice(data.indexOf(":") + 1), messageId: IF_MESSAGE },
    ...extra,
  });
  const written = (reasonCode: string, appendStatus = "appended") => vi.fn(async () => ({ result: reasonCode, reasonCode, ack: "Approved", appendStatus }));

  it("forwards m8 / pv1 callbacks with the verified Discord delivery binding to the idea-foundry ingress", async () => {
    const t = await setup();
    for (const [data, reasonCode] of [["m8:v1:approve:DEC-PV1-006-PRODUCT-001", "m8-decision-written"], ["pv1:issue:ready:production-v1-20260824-009", "pv1-issue-decision-written"]]) {
      const ideaFoundry = written(reasonCode!);
      const result = await t.click("unused", { ...ifContext(data!), ideaFoundry });
      expect(result).toMatchObject({ result: "idea-foundry-decision-written", reasonCode, consumed: true, mutated: true });
      expect(ideaFoundry).toHaveBeenCalledWith({ data, delivery: { messageId: IF_MESSAGE, channelId: CH_IDEA, guildId: GUILD, userId: HUMAN } });
    }
  });

  it("maps an idea-foundry replay to already-consumed and passes idea-foundry rejections through without mutation", async () => {
    const t = await setup();
    const replay = await t.click("unused", { ...ifContext("m8:v1:approve:DEC-1"), ideaFoundry: written("m8-decision-written", "replayed") });
    expect(replay).toMatchObject({ result: "already-consumed", consumed: false, mutated: false });
    const rejected = await t.click("unused", {
      ...ifContext("m8:v1:approve:DEC-1"),
      ideaFoundry: vi.fn(async () => ({ result: "rejected", reasonCode: "message-mismatch", ack: "Rejected (message-mismatch)" })),
    });
    expect(rejected).toMatchObject({ result: "rejected", reasonCode: "message-mismatch", consumed: false, mutated: false });
  });

  it("fails closed before the idea-foundry ingress: Telegram authority, wrong user, wrong guild, wrong channel, unbound message, modal", async () => {
    const t = await setup();
    const ideaFoundry = written("m8-decision-written");
    const data = "m8:v1:approve:DEC-1";
    expect(await t.click("unused", { ...ifContext(data), ideaFoundry, authority: TELEGRAM_AUTHORITY })).toMatchObject({ result: "not-authoritative", mutated: false });
    expect(await t.click("unused", { ...ifContext(data), ideaFoundry, senderId: OTHER_USER })).toMatchObject({ reasonCode: "sender-not-allowed" });
    expect(await t.click("unused", { ...ifContext(data), ideaFoundry, guildId: "1999999999999999999" })).toMatchObject({ reasonCode: "wrong-guild" });
    expect(await t.click("unused", { ...ifContext(data), ideaFoundry, conversationId: `channel:${CH_BOOKSHELF}` })).toMatchObject({ reasonCode: "wrong-channel" });
    expect(await t.click("unused", { ...ifContext(data), ideaFoundry, interaction: { data, namespace: "m8", payload: "v1" } })).toMatchObject({ reasonCode: "delivery-unbound" });
    expect(await t.click("unused", { ...ifContext(data), ideaFoundry, interaction: { data, namespace: "m8", messageId: IF_MESSAGE, kind: "modal" } })).toMatchObject({ reasonCode: "action-not-allowed" });
    expect(await t.click("unused", ifContext(data))).toMatchObject({ reasonCode: "idea-foundry-ingress-unavailable", mutated: false });
    expect(ideaFoundry).not.toHaveBeenCalled();
  });

  it("builds transport-specific idea-foundry CLI bindings and refuses an incomplete Discord binding", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { processIdeaFoundryDecisionCallback } = await import("../scripts/human-decision-transport/idea-foundry-ingress.mjs");
    const stateRoot = await tempState();
    const repoRoot = path.join(path.dirname(stateRoot), "if");
    const stateDir = path.join(repoRoot, "state");
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, "scripts", "m8_callback_ingress.py"), "{}");
    await fs.writeFile(path.join(stateDir, "production-v1-current-pending-decision-context.json"), "{}");
    await fs.writeFile(path.join(stateDir, "production-v1-current-pending-issue-ready-context.json"), "{}");
    const config = { integrations: { ideaFoundryM8: { repoRoot, stateDir } } };
    const calls: string[][] = [];
    const spawn = (_cmd: string, argv: string[]) => {
      calls.push(argv);
      return { status: 0, stdout: `${JSON.stringify({ ack: "Approved", append_status: "appended" })}\n`, stderr: "" };
    };
    const discord = processIdeaFoundryDecisionCallback({
      data: "pv1:issue:ready:production-v1-20260824-009",
      transport: "discord",
      delivery: { messageId: "1560000000000000001", channelId: CH_IDEA, guildId: GUILD, userId: HUMAN },
      config,
      kitStateRoot: stateRoot,
      spawn,
    });
    expect(discord).toMatchObject({ reasonCode: "pv1-issue-decision-written", ack: "Approved", appendStatus: "appended" });
    const discordArgs = calls[0]!.join(" ");
    expect(discordArgs).toContain(`--transport discord --discord-message-id 1560000000000000001 --discord-channel-id ${CH_IDEA} --discord-guild-id ${GUILD} --discord-user-id ${HUMAN} --kit-state-root ${stateRoot}`);
    expect(discordArgs).not.toContain("--telegram-");

    processIdeaFoundryDecisionCallback({ data: "m8:v1:approve:DEC-1", transport: "telegram", delivery: { messageId: "572", senderId: "8000000001" }, config, spawn });
    const telegramArgs = calls[1]!.join(" ");
    expect(telegramArgs).toContain("--telegram-message-id 572 --telegram-sender-id 8000000001");
    expect(telegramArgs).not.toContain("--transport");

    const unbound = processIdeaFoundryDecisionCallback({ data: "m8:v1:approve:DEC-1", transport: "discord", delivery: { messageId: "1560000000000000001", guildId: GUILD, userId: HUMAN }, config, spawn });
    expect(unbound).toMatchObject({ result: "rejected", reasonCode: "delivery-unbound" });
    expect(calls).toHaveLength(2);
  });
});

function answerTokenFromCard(card: Card): string {
  const modal = (card as Card & { components?: { modal?: { callbackData?: string } } }).components?.modal;
  if (!modal?.callbackData) throw new Error("card has no ANSWER form");
  return modal.callbackData.slice(3);
}

describe("Discord ANSWER (bound modal form)", () => {
  const modalSubmit = (token: string, text: string | null, extra: Json = {}) => ({
    interaction: {
      kind: "modal",
      data: `ak:${token}`,
      namespace: "ak",
      payload: token,
      messageId: "5001",
      fields: text === null ? [] : [{ id: "f1", name: "answer", values: [text] }],
    },
    ...extra,
  });

  it("offers ANSWER only as a bound form restricted to the allowed users", async () => {
    const t = await setup();
    await t.reconcile();
    const card = t.sent[0]!.card as Card & { components: { reusable: boolean; blocks: Array<{ buttons: Array<Json> }>; modal: Json } };
    expect(Object.keys(tokensFromCard(card)).sort()).toEqual(["approve", "decline", "defer"]);
    expect(card.components.reusable).toBe(true);
    expect(card.components.modal).toMatchObject({ allowedUsers: [HUMAN], fields: [expect.objectContaining({ name: "answer", required: true, maxLength: 4000 })] });
    expect(card.components.blocks[0]!.buttons.map((b) => b.label)).toEqual(card.presentation.blocks[0]!.buttons.filter((b) => b.value).map((b) => b.label));
  });

  it("writes the answer once to the Issue, keeps the decision open, and reissues the card without ANSWER", async () => {
    const t = await setup();
    await t.reconcile();
    const token = answerTokenFromCard(t.sent[0]!.card);
    const result = await t.click(token, modalSubmit(token, "API 仕様は v2 を前提にしてください"));
    expect(result).toMatchObject({ result: "answer-written", consumed: true });
    expect(t.github.comments).toHaveLength(1);
    expect(t.github.comments[0]).toContain("API 仕様は v2 を前提にしてください");
    expect(t.github.transitions).toEqual([]);
    const answer = t.m.readActionInteractionByDigest({ stateRoot: t.stateRoot, tokenDigest: t.canonical.answer.tokenDigest });
    expect(answer).toMatchObject({ state: "consumed", resultAction: "answer", answerTransport: "Discord" });
    expect(t.canonicalState("approve")).toBe("pending");
    expect(t.m.readDeliveryRecord(t.stateRoot, t.decisionId()).attempts[0].state).toBe("active");

    expect(await t.click(token, modalSubmit(token, "second"))).toMatchObject({ consumed: false, mutated: false });
    expect(t.github.comments).toHaveLength(1);

    const next = await t.reconcile();
    expect(next.deliveries[0]).toMatchObject({ result: "redelivered", reasonCode: "canonical-changed" });
    expect((t.sent[1]!.card as Card & { components?: unknown }).components).toBeUndefined();
    expect(await t.click(tokensFromCard(t.sent[1]!.card).approve!)).toMatchObject({ result: "approved", consumed: true });
  });

  it("rejects wrong user, wrong channel, Telegram authority, empty text, plain clicks and non-ANSWER modals without mutation", async () => {
    const t = await setup();
    await t.reconcile();
    const token = answerTokenFromCard(t.sent[0]!.card);
    const approveToken = tokensFromCard(t.sent[0]!.card).approve!;
    expect(await t.click(token, modalSubmit(token, "x", { senderId: OTHER_USER }))).toMatchObject({ reasonCode: "sender-not-allowed", mutated: false });
    expect(await t.click(token, modalSubmit(token, "x", { conversationId: `channel:${CH_IDEA}` }))).toMatchObject({ reasonCode: "wrong-channel", mutated: false });
    expect(await t.click(token, modalSubmit(token, "x", { authority: TELEGRAM_AUTHORITY }))).toMatchObject({ result: "not-authoritative", mutated: false });
    expect(await t.click(token, modalSubmit(token, null))).toMatchObject({ reasonCode: "invalid-answer", mutated: false });
    expect(await t.click(token, modalSubmit(token, "   "))).toMatchObject({ reasonCode: "invalid-answer", mutated: false });
    expect(await t.click(token)).toMatchObject({ reasonCode: "action-not-allowed", mutated: false });
    expect(await t.click(approveToken, modalSubmit(approveToken, "x"))).toMatchObject({ reasonCode: "action-not-allowed", mutated: false });
    expect(t.canonicalState("answer")).toBe("pending");
    expect(t.canonicalState("approve")).toBe("pending");
    expect(t.github.comments).toEqual([]);
  });

  it("rejects an ANSWER form from a replaced (stale) card", async () => {
    const t = await setup();
    await t.reconcile();
    const stale = answerTokenFromCard(t.sent[0]!.card);
    t.advance(TTL_MS + 1000);
    await t.reconcile();
    expect(await t.click(stale, modalSubmit(stale, "late answer"))).toMatchObject({ reasonCode: "stale-delivery", mutated: false });
    expect(t.canonicalState("answer")).toBe("pending");
    const fresh = answerTokenFromCard(t.sent[1]!.card);
    expect(await t.click(fresh, modalSubmit(fresh, "on time"))).toMatchObject({ result: "answer-written" });
  });

  it("reverts the answer to pending when the Issue comment cannot be written", async () => {
    const t = await setup();
    await t.reconcile();
    const token = answerTokenFromCard(t.sent[0]!.card);
    const failing = await t.m.processHumanDecisionActionByDigest({
      stateRoot: t.stateRoot,
      tokenDigest: t.canonical.answer.tokenDigest,
      callback: { action: "answer", senderId: HUMAN },
      trustedSenderIds: [HUMAN],
      transportLabel: "Discord",
      answerText: "x",
      answerGithub: { listComments: async () => [], createComment: async () => { throw new Error("gh down"); } },
    });
    expect(failing).toMatchObject({ result: "rejected", reasonCode: "answer-write-failed" });
    expect(t.canonicalState("answer")).toBe("pending");
    expect(await t.click(token, modalSubmit(token, "retry"))).toMatchObject({ result: "answer-written" });
  });

  it("keeps Telegram answer mode on Telegram: a non-Telegram session never binds plain text", async () => {
    const t = await setup();
    const session = t.m.createAnswerSession({ stateRoot: t.stateRoot, interaction: t.canonical.answer, senderId: "8000000001" });
    expect(session.transport).toBe("telegram");
    const root = path.join(t.stateRoot, "notifications", "answer-sessions");
    const [digest] = await fs.readdir(root);
    const file = path.join(root, digest!, "session.json");
    const stored = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...stored, transport: "discord" }));
    const result = await t.m.processAnswerModeMessage({ stateRoot: t.stateRoot, inbound: { senderId: "8000000001", text: "hi", fromBot: false }, trustedSenderIds: ["8000000001"] });
    expect(result).toMatchObject({ handled: false, reasonCode: "no-active-session" });
  });
});

describe("Discord component expiry and durable redelivery", () => {
  it("J9/J10/J11/J12: component expiry redelivers the same canonical decision and the old card cannot consume", async () => {
    const t = await setup();
    await t.reconcile();
    const oldTokens = tokensFromCard(t.sent[0]!.card);
    t.advance(TTL_MS + 1000);
    const redelivered = await t.reconcile();
    expect(redelivered.deliveries).toEqual([expect.objectContaining({ result: "redelivered", deliveryAttempt: 2 })]);
    expect(t.canonicalState("approve")).toBe("pending");
    expect(t.sent).toHaveLength(2);
    const record = t.m.readDeliveryRecord(t.stateRoot, t.decisionId());
    expect(record.decisionId).toBe(t.decisionId());
    expect(record.attempts.map((a: Json) => a.state)).toEqual(["expired", "active"]);
    expect(record.attempts[0].actions.map((a: Json) => a.canonicalTokenDigest)).toEqual(record.attempts[1].actions.map((a: Json) => a.canonicalTokenDigest));
    expect(t.sent[1]!.card.message).toContain(`判断ID: \`${t.decisionId()}\``);
    expect(t.sent[1]!.card.message).toBe(t.sent[0]!.card.message);
    const audit = t.m.readDeliveryAudit(t.stateRoot, t.decisionId()).map((e: Json) => e.event);
    expect(audit).toEqual(["delivered", "delivery-expired", "redelivered"]);

    const stale = await t.click(oldTokens.approve!);
    expect(stale).toMatchObject({ result: "rejected", reasonCode: "stale-delivery", mutated: false });
    expect(t.canonicalState("approve")).toBe("pending");
    const newTokens = tokensFromCard(t.sent[1]!.card);
    expect(newTokens.approve).not.toBe(oldTokens.approve);
    expect(await t.click(newTokens.approve!)).toMatchObject({ result: "approved", consumed: true });
    expect(t.github.transitions).toHaveLength(1);
  });

  it("redelivers before expiry within the safety margin and supersedes the previous card", async () => {
    const t = await setup();
    await t.reconcile();
    const oldTokens = tokensFromCard(t.sent[0]!.card);
    t.advance(TTL_MS - 5 * 60 * 1000);
    expect((await t.reconcile()).deliveries[0]).toMatchObject({ result: "redelivered", reasonCode: "component-expiring" });
    const record = t.m.readDeliveryRecord(t.stateRoot, t.decisionId());
    expect(record.attempts.map((a: Json) => a.state)).toEqual(["superseded", "active"]);
    expect(record.attempts.filter((a: Json) => a.state === "active")).toHaveLength(1);
    expect(await t.click(oldTokens.approve!)).toMatchObject({ reasonCode: "stale-delivery", mutated: false });
  });

  it("duplicate reconcile commands are idempotent (sequential and concurrent)", async () => {
    const t = await setup();
    await t.reconcile();
    expect((await t.reconcile()).deliveries).toEqual([expect.objectContaining({ result: "active", deliveryAttempt: 1 })]);
    t.advance(TTL_MS + 1);
    const [a, b] = await Promise.all([t.reconcile(), t.reconcile()]);
    const results = [...a.deliveries, ...b.deliveries].map((d: Json) => d.result).sort();
    expect(results).toContain("redelivered");
    expect(results.filter((r) => r === "redelivered")).toHaveLength(1);
    expect(t.sent).toHaveLength(2);
  });

  it("does not deliver a decision that another process resolved after the reconcile scan", async () => {
    const t = await setup();
    const other = t.m.createActionInteraction({
      stateRoot: t.stateRoot,
      event: writeEvent({ issueNumber: 78, claimRunId: "read-78", approvalContextDigest: "ctx-78" }),
      telegramMessageReference: { provider: "telegram", messageId: "901" },
      allowedActions: ["approve"],
    });
    const otherId = t.m.decisionIdForInteraction(other);
    const sentTo: string[] = [];
    const result = await t.reconcile({
      send: async ({ card }: Sent) => {
        sentTo.push(String(card.message));
        if (sentTo.length === 1) {
          const target = card.message.includes("Issue: #77") ? other : t.canonical.approve;
          await t.m.processTelegramActionCallback({
            stateRoot: t.stateRoot,
            github: fakeGithub().client,
            trustedSenderIds: ["8000000001"],
            callback: { data: `ak:${target.token}`, action: "approve", senderId: "8000000001" },
          });
        }
        return { ok: true, messageId: String(6000 + sentTo.length) };
      },
    });
    expect(sentTo).toHaveLength(1);
    expect(result.deliveries.map((d: Json) => d.result).sort()).toEqual(["delivered", "not-actionable"]);
    expect([t.decisionId(), otherId]).toContain(result.deliveries.find((d: Json) => d.result === "not-actionable")?.decisionId);
  });

  it("delivers a new merge generation (new head SHA) after the previous one was merge-blocked", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const mergeEvent = (sha: string) => ({
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 77,
      pullRequestNumber: 120,
      expectedHeadSha: sha,
      claimRunId: "write-77",
    });
    const blocked = m.createMergeInteraction({ stateRoot, event: mergeEvent("a".repeat(40)), telegramMessageReference: { provider: "telegram", messageId: "910" } });
    const file = path.join(stateRoot, "notifications", "actions", blocked.tokenDigest.slice(0, 2), blocked.tokenDigest, "interaction.json");
    const stored = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...stored, state: "merge_blocked" }));
    for (const action of ["merge", "defer"]) {
      m.createMergeInteraction({ stateRoot, event: mergeEvent("b".repeat(40)), telegramMessageReference: { provider: "telegram", messageId: "911" }, allowedActions: [action] });
    }
    const sent: Sent[] = [];
    const result = await m.reconcileDiscordDeliveries({
      stateRoot,
      authority: DISCORD_AUTHORITY,
      registry: registry(),
      componentTtlMs: TTL_MS,
      send: async (payload: Sent) => {
        sent.push(payload);
        return { ok: true, messageId: "7100" };
      },
    });
    expect(result.deliveries).toEqual([expect.objectContaining({ result: "delivered" })]);
    expect(result.deliveries[0].decisionId).not.toBe(m.decisionIdForInteraction(blocked));
    expect(Object.keys(tokensFromCard(sent[0]!.card)).sort()).toEqual(["defer", "merge"]);
    expect(sent[0]!.card.message).toContain(`HEAD: \`${"b".repeat(40)}\``);
  });

  it("J13: concurrent duplicate clicks consume at most once", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    const [x, y] = await Promise.all([t.click(tokens.approve!), t.click(tokens.approve!)]);
    const consumed = [x, y].filter((r: Json) => r.consumed === true);
    expect(consumed).toHaveLength(1);
    expect(t.github.transitions).toEqual(["agent:analyzed->agent:write-approved"]);
  });

  it("a click on another action after the decision was resolved elsewhere returns already-consumed", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    await t.m.processTelegramActionCallback({
      stateRoot: t.stateRoot,
      github: t.github.client,
      trustedSenderIds: ["8000000001"],
      callback: { data: `ak:${t.canonical.approve.token}`, action: "approve", senderId: "8000000001" },
    });
    expect(t.canonicalState("approve")).toBe("consumed");
    expect(await t.click(tokens.decline!)).toMatchObject({ result: "already-consumed", mutated: false });
    expect(t.canonicalState("decline")).toBe("pending");
    const closed = await t.reconcile();
    expect(closed.deliveries).toEqual([]);
  });

  it("marks a card spent when a click does not resolve the decision so the next reconcile redelivers", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    const failing = await t.m.handleDiscordAuthoritativeInteraction({
      context: {
        channel: "discord",
        guildId: GUILD,
        senderId: HUMAN,
        conversationId: `channel:${CH_BOOKSHELF}`,
        interaction: { data: `ak:${tokens.approve}`, namespace: "ak" },
      },
      authority: DISCORD_AUTHORITY,
      stateRoot: t.stateRoot,
      registry: registry(),
      consume: async () => ({ result: "rejected", reasonCode: "transient", canonicalMutationAttempted: false }),
    });
    expect(failing).toMatchObject({ consumed: false, mutated: false });
    expect(t.canonicalState("approve")).toBe("pending");
    expect((await t.reconcile()).deliveries[0]).toMatchObject({ result: "redelivered", reasonCode: "no-active-delivery" });
  });
});

describe("Restart and crash safety", () => {
  it("J14: redelivery state survives a restart and an orphaned send is never actionable", async () => {
    const t = await setup();
    await t.reconcile();
    t.advance(TTL_MS - 60 * 1000);
    let orphanCard: Card | null = null;
    // Crash between send and activation: the send never returns and the process dies holding the lock.
    void t.m.reconcileDiscordDeliveries({
      stateRoot: t.stateRoot,
      authority: DISCORD_AUTHORITY,
      registry: registry(),
      componentTtlMs: TTL_MS,
      now: () => new Date("2026-09-27T12:29:00.000Z"),
      send: ({ card }: Sent) => {
        orphanCard = card;
        return new Promise(() => {});
      },
    });
    await vi.waitFor(() => expect(orphanCard).not.toBeNull());
    await fs.rm(path.join(t.stateRoot, "notifications", "discord-deliveries", t.decisionId(), "lock"), { force: true });

    vi.resetModules();
    const restarted = await modules();
    const after = await restarted.reconcileDiscordDeliveries({
      stateRoot: t.stateRoot,
      authority: DISCORD_AUTHORITY,
      registry: registry(),
      componentTtlMs: TTL_MS,
      now: () => new Date("2026-09-27T12:29:30.000Z"),
      send: async ({ channelId, card }: Sent) => {
        t.sent.push({ channelId, card });
        return { ok: true, messageId: "7001" };
      },
    });
    expect(after.deliveries[0]).toMatchObject({ result: "redelivered", deliveryAttempt: 3 });
    const record = restarted.readDeliveryRecord(t.stateRoot, t.decisionId());
    expect(record.attempts.map((a: Json) => a.state)).toEqual(["superseded", "abandoned", "active"]);

    const orphanTokens = tokensFromCard(orphanCard!);
    expect(await t.click(orphanTokens.approve!)).toMatchObject({ reasonCode: "stale-delivery", mutated: false });
    const again = await restarted.reconcileDiscordDeliveries({
      stateRoot: t.stateRoot,
      authority: DISCORD_AUTHORITY,
      registry: registry(),
      componentTtlMs: TTL_MS,
      now: () => new Date("2026-09-27T12:30:00.000Z"),
      send: async () => ({ ok: true, messageId: "never" }),
    });
    expect(again.deliveries[0]).toMatchObject({ result: "active", deliveryAttempt: 3 });
    const latest = tokensFromCard(t.sent.at(-1)!.card);
    expect(await t.click(latest.approve!)).toMatchObject({ result: "approved", consumed: true });
  });

  it("a failed send keeps the previous active card and never creates a second decision", async () => {
    const t = await setup();
    await t.reconcile();
    t.advance(TTL_MS - 60 * 1000);
    const failed = await t.reconcile({ send: async () => ({ ok: false }) });
    expect(failed.deliveries[0]).toMatchObject({ result: "failed" });
    const record = t.m.readDeliveryRecord(t.stateRoot, t.decisionId());
    expect(record.attempts.map((a: Json) => a.state)).toEqual(["active", "failed"]);
    expect(t.m.readActionInteractions(t.stateRoot).filter((i: Json) => i.state === "pending")).toHaveLength(4);
    const tokens = tokensFromCard(t.sent[0]!.card);
    expect(await t.click(tokens.approve!)).toMatchObject({ result: "approved" });
  });
});

describe("Authority modes", () => {
  it("J16: telegram authority keeps Discord non-authoritative and reconcile sends nothing", async () => {
    const t = await setup({ authority: TELEGRAM_AUTHORITY });
    const result = await t.reconcile();
    expect(result).toMatchObject({ result: "not-authoritative", deliveries: [] });
    expect(t.sent).toHaveLength(0);
    const click = await t.click("anything-123456", { authority: TELEGRAM_AUTHORITY });
    expect(click).toMatchObject({ result: "not-authoritative", mutated: false });
    expect(t.canonicalState("approve")).toBe("pending");
  });

  it("resolves the shared authority document fail-closed", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { resolveHumanDecisionAuthority, resolveDiscordComponentTtlMs } = await import("../scripts/human-decision-transport/authority-config.mjs");
    expect(resolveHumanDecisionAuthority({ schemaVersion: 1, authorityTransport: "telegram" })).toMatchObject({ ok: true, authorityTransport: "telegram" });
    expect(resolveHumanDecisionAuthority({})).toMatchObject({ ok: false });
    expect(resolveHumanDecisionAuthority({ schemaVersion: 1, authorityTransport: "discord" })).toMatchObject({ ok: false, reasonCode: "discord-authority-config-missing" });
    expect(resolveHumanDecisionAuthority({ schemaVersion: 1, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: ["*"] } })).toMatchObject({ ok: false });
    expect(resolveHumanDecisionAuthority({ schemaVersion: 1, authorityTransport: "telegram", authorityTransports: ["telegram", "discord"] })).toMatchObject({ ok: false, reasonCode: "human-decision-authority-ambiguous" });
    expect(resolveHumanDecisionAuthority({ schemaVersion: 1, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } })).toMatchObject({ ok: true, authorityTransport: "discord" });
    expect(resolveDiscordComponentTtlMs({})).toBe(1_800_000);
    expect(resolveDiscordComponentTtlMs({ channels: { discord: { agentComponents: { ttlMs: 999_999_999 } } } })).toBe(86_400_000);
  });
});

async function runtimeConfigFile(stateRoot: string, authority?: Json) {
  const file = path.join(path.dirname(stateRoot), "runtime.json");
  await fs.writeFile(file, `${JSON.stringify({ schemaVersion: 1, repoKey: "bookshelf", stateRoot })}\n`, { mode: 0o600 });
  if (authority) await writeAuthorityFile(stateRoot, authority);
  return file;
}

async function writeAuthorityFile(stateRoot: string, authority: Json, mode = 0o600) {
  const file = path.join(stateRoot, "human-decision", "authority.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify({ schemaVersion: 1, ...authority })}\n`, { mode });
  await fs.chmod(file, mode);
  return file;
}

describe("J4: Telegram under Discord authority", () => {
  const DISCORD_BLOCK = { authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };
  const openclawConfig = { channels: { telegram: { allowFrom: ["telegram:8000000001"] } }, integrations: { ideaFoundryM8: { script: "/nonexistent/m8.py" } } };

  it("returns NOT_AUTHORITATIVE for ak / m8 / pv1 callbacks with mutated=false and consume=false", async () => {
    const t = await setup();
    const runtimeConfigPath = await runtimeConfigFile(t.stateRoot, DISCORD_BLOCK);
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback, telegramCallbackAckText } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const actionHandler = vi.fn();
    for (const data of [`ak:${t.canonical.approve.token}`, "m8:v1:approve:DEC-001", "pv1:issue:ready:production-v1-20260824-009"]) {
      const result = await handleOpenClawTelegramCallback({
        event: { callbackData: data, senderId: "8000000001" },
        ctx: { channelId: "telegram", senderId: "8000000001" },
        openclawConfig,
        runtimeConfigPath,
        actionHandler,
      });
      expect(result).toMatchObject({ handled: true, reasonCode: "telegram-not-authoritative", result: { result: "not-authoritative", mutated: false, consume: false } });
      expect(telegramCallbackAckText(result)).toMatch(/NOT_AUTHORITATIVE/);
    }
    expect(actionHandler).not.toHaveBeenCalled();
    expect(t.canonicalState("approve")).toBe("pending");
  });

  it("fails closed when the runtime config cannot be read, and keeps Telegram authoritative without an authority file", async () => {
    const t = await setup();
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const actionHandler = vi.fn(async () => ({ result: "approved" }));
    const invalid = await handleOpenClawTelegramCallback({
      event: { callbackData: "m8:v1:approve:DEC-001", senderId: "8000000001" },
      ctx: { channelId: "telegram" },
      openclawConfig,
      runtimeConfigPath: path.join(t.stateRoot, "missing.json"),
      actionHandler,
    });
    expect(invalid).toMatchObject({ handled: true, result: { mutated: false, consume: false } });
    const telegramPath = await runtimeConfigFile(t.stateRoot);
    const ok = await handleOpenClawTelegramCallback({
      event: { callbackData: `ak:${t.canonical.approve.token}`, senderId: "8000000001" },
      ctx: { channelId: "telegram" },
      openclawConfig,
      runtimeConfigPath: telegramPath,
      actionHandler,
    });
    expect(ok).toMatchObject({ handled: true, reasonCode: "approved" });
    expect(actionHandler).toHaveBeenCalledTimes(1);
  });

  it("refuses Telegram M8 text approvals and answer-mode text under Discord authority", async () => {
    const t = await setup();
    const runtimeConfigPath = await runtimeConfigFile(t.stateRoot, DISCORD_BLOCK);
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramMessageReceived, handleOpenClawTelegramPlainText } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const writeback = vi.fn();
    const text = await handleOpenClawTelegramMessageReceived({
      event: { content: "承認", replyToId: "900", from: "8000000001", metadata: { messageId: "901" } },
      ctx: { channelId: "telegram" },
      openclawConfig,
      runtimeConfigPath,
      writeback,
    });
    expect(text).toMatchObject({ handled: true, reasonCode: "telegram-not-authoritative" });
    expect(writeback).not.toHaveBeenCalled();
    const answerHandler = vi.fn();
    const answer = await handleOpenClawTelegramPlainText({
      event: { content: "補足です", from: "8000000001" },
      ctx: { channelId: "telegram" },
      openclawConfig,
      runtimeConfigPath,
      answerHandler,
    });
    expect(answer).toMatchObject({ handled: false, reasonCode: "telegram-not-authoritative" });
    expect(answerHandler).not.toHaveBeenCalled();
  });
});

describe("Authority switch rehearsal (isolated state root)", () => {
  const DISCORD_DOC = { authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };
  const openclawConfig = { channels: { telegram: { allowFrom: ["telegram:8000000001"] } }, integrations: { ideaFoundryM8: { script: "/nonexistent/m8.py" } } };

  it("telegram -> discord -> telegram keeps one decision, one actionable card per authority, and deferred stays deferred", async () => {
    const t = await setup();
    const deferredCanonical = ["approve", "defer"].map((action) => t.m.createActionInteraction({
      stateRoot: t.stateRoot,
      event: writeEvent({ issueNumber: 78, claimRunId: "read-78" }),
      telegramMessageReference: { provider: "telegram", messageId: "901" },
      allowedActions: [action],
    }));
    const deferredId = t.m.decisionIdForInteraction(deferredCanonical[0]);
    const pendingCount = () => t.m.readActionInteractions(t.stateRoot).filter((i: Json) => i.state === "pending").length;
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawDiscordInteractive } = await import("../scripts/human-decision-transport/openclaw-discord-inbound.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const runtimeConfigPath = await runtimeConfigFile(t.stateRoot);
    const discordClick = (token: string) => handleOpenClawDiscordInteractive({
      context: {
        channel: "discord",
        guildId: GUILD,
        senderId: HUMAN,
        conversationId: `channel:${CH_BOOKSHELF}`,
        interaction: { data: `ak:${token}`, namespace: "ak", payload: token },
      },
      runtimeConfigPath,
      loadFleetRegistry: async () => registry(),
      consumeOptions: { github: t.github.client },
    });
    const telegramHandler = vi.fn(async () => ({ result: "approved" }));
    const telegramClick = () => handleOpenClawTelegramCallback({
      event: { callbackData: `ak:${t.canonical.approve.token}`, senderId: "8000000001" },
      ctx: { channelId: "telegram", senderId: "8000000001" },
      openclawConfig,
      runtimeConfigPath,
      actionHandler: telegramHandler,
    });
    expect(pendingCount()).toBe(6);

    // Telegram authority (no authority file): Discord reconcile sends nothing.
    expect(await t.reconcile({ authority: TELEGRAM_AUTHORITY })).toMatchObject({ result: "not-authoritative", deliveries: [] });
    expect(t.sent).toHaveLength(0);

    // telegram -> discord: the pending decisions are delivered on Discord with the same identity.
    await writeAuthorityFile(t.stateRoot, DISCORD_DOC);
    const delivered = await t.reconcile({ authority: DISCORD_AUTHORITY });
    expect(delivered.deliveries.map((d: Json) => [d.decisionId, d.result]).sort()).toEqual([[deferredId, "delivered"], [t.decisionId(), "delivered"]].sort());
    expect(pendingCount()).toBe(6);
    expect(await telegramClick()).toMatchObject({ handled: true, reasonCode: "telegram-not-authoritative", result: { mutated: false, consume: false } });
    expect(telegramHandler).not.toHaveBeenCalled();
    const deferredCard = t.sent.find((s) => s.card.message.includes(`判断ID: \`${deferredId}\``))!;
    expect(await discordClick(tokensFromCard(deferredCard.card).defer!)).toMatchObject({ result: "deferred", consumed: true });
    expect((await t.reconcile({ authority: DISCORD_AUTHORITY })).deliveries).toEqual([expect.objectContaining({ decisionId: t.decisionId(), result: "active" })]);
    expect(t.sent).toHaveLength(2);
    const card = t.sent.find((s) => s.card.message.includes(`判断ID: \`${t.decisionId()}\``))!;
    const discordTokens = tokensFromCard(card.card);

    // discord -> telegram rollback: the Discord card is non-authoritative, Telegram consumes again.
    await writeAuthorityFile(t.stateRoot, { authorityTransport: "telegram" });
    expect(await discordClick(discordTokens.approve!)).toMatchObject({ result: "not-authoritative", mutated: false });
    expect(await t.reconcile({ authority: TELEGRAM_AUTHORITY })).toMatchObject({ result: "not-authoritative", deliveries: [] });
    expect(t.canonicalState("approve")).toBe("pending");
    expect(await telegramClick()).toMatchObject({ handled: true, reasonCode: "approved" });
    expect(telegramHandler).toHaveBeenCalledTimes(1);

    // Re-cutover: the still-valid Discord card stays the single active delivery; the deferred decision is never woken.
    await writeAuthorityFile(t.stateRoot, DISCORD_DOC);
    const again = await t.reconcile({ authority: DISCORD_AUTHORITY });
    expect(again.deliveries).toEqual([expect.objectContaining({ decisionId: t.decisionId(), result: "active", deliveryAttempt: 1 })]);
    expect(t.sent).toHaveLength(2);
    const record = t.m.readDeliveryRecord(t.stateRoot, t.decisionId());
    expect(record.attempts.filter((a: Json) => a.state === "active")).toHaveLength(1);
    expect(t.m.readActionInteractions(t.stateRoot).filter((i: Json) => i.state === "deferred").map((i: Json) => t.m.decisionIdForInteraction(i))).toEqual([deferredId]);
    expect(t.github.transitions).toEqual([]);
  });
});

describe("OpenClaw Discord adapter routing", () => {
  it("routes to the authoritative path only when the runtime config makes Discord the authority", async () => {
    const t = await setup();
    await t.reconcile();
    const tokens = tokensFromCard(t.sent[0]!.card);
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawDiscordInteractive } = await import("../scripts/human-decision-transport/openclaw-discord-inbound.mjs");
    const context = {
      channel: "discord",
      guildId: GUILD,
      senderId: HUMAN,
      conversationId: `channel:${CH_BOOKSHELF}`,
      interaction: { data: `ak:${tokens.approve}`, namespace: "ak", payload: tokens.approve },
    };
    const shadowPath = await runtimeConfigFile(t.stateRoot);
    const shadow = await handleOpenClawDiscordInteractive({ context, runtimeConfigPath: shadowPath, loadFleetRegistry: async () => registry() });
    expect(shadow).toMatchObject({ result: "not-authoritative", mutated: false });
    expect(t.canonicalState("approve")).toBe("pending");

    const discordPath = await runtimeConfigFile(t.stateRoot, { authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } });
    const authoritative = await handleOpenClawDiscordInteractive({
      context,
      runtimeConfigPath: discordPath,
      loadFleetRegistry: async () => registry(),
      consumeOptions: { github: t.github.client },
    });
    expect(authoritative).toMatchObject({ result: "approved", consumed: true });

    const broken = await handleOpenClawDiscordInteractive({ context, runtimeConfigPath: path.join(t.stateRoot, "missing.json") });
    expect(broken).toMatchObject({ result: "rejected", reasonCode: "runtime-config-invalid", mutated: false });
  });
});
