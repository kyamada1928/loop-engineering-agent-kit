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
const TTL_MS = 24 * 60 * 60 * 1000;

const DISCORD_AUTHORITY = { ok: true, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };
const TELEGRAM_AUTHORITY = { ok: true, authorityTransport: "telegram", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };

type Json = Record<string, unknown>;
type Button = { label: string; value?: string; url?: string; style?: string };
type Card = { message: string; presentation: { blocks: Array<{ buttons: Button[] }> }; components?: unknown };
type Sent = { channelId: string; card: Card };

function repoEntry(repoKey: string, repo: string, channelId: string | null) {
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
    ...(channelId ? { discordChannelId: channelId } : {}),
  };
}

function registry() {
  return {
    schemaVersion: 1,
    repositories: [repoEntry("bookshelf", "BookShelf", CH_BOOKSHELF), repoEntry("idea-foundry", "idea-foundry", CH_IDEA), repoEntry("mapalbum", "MapAlbum", null)],
  };
}

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-cutover-smoke-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fs.mkdir(stateRoot, { mode: 0o700 });
  return stateRoot;
}

async function writeAuthorityFile(stateRoot: string, transport: "discord" | "telegram") {
  const dir = path.join(stateRoot, "human-decision");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const document = { schemaVersion: 1, authorityTransport: transport, discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };
  await fs.writeFile(path.join(dir, "authority.json"), `${JSON.stringify(document)}\n`, { mode: 0o600 });
}

async function modules() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const bridge = await import("../scripts/telegram-actions/bridge.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const delivery = await import("../scripts/human-decision-transport/discord-delivery.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const authority = await import("../scripts/human-decision-transport/discord-authority.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const smoke = await import("../scripts/human-decision-transport/cutover-smoke.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const rollback = await import("../scripts/human-decision-transport/rollback-check.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const quiescence = await import("../scripts/telegram-actions/quiescence.mjs");
  return { ...bridge, ...delivery, ...authority, ...smoke, rollbackCheck: rollback.rollbackCheck, classifyHumanDecision: quiescence.classifyHumanDecision };
}

/** Any property access means a business path was reached. */
function forbidden(name: string, touched: string[]) {
  return new Proxy({}, {
    get(_target, property) {
      touched.push(`${name}.${String(property)}`);
      throw new Error(`${name} must not be used by a cutover smoke`);
    },
  });
}

async function setup(options: { authority?: Json } = {}) {
  const m = await modules();
  const stateRoot = await tempState();
  const auth = options.authority ?? DISCORD_AUTHORITY;
  const clock = new Date("2026-09-28T12:00:00.000Z");
  const sent: Sent[] = [];
  const send = async ({ channelId, card }: Sent) => {
    sent.push({ channelId, card });
    return { ok: true, messageId: `156000000000000000${sent.length}` };
  };
  const reconcile = ({ decisionId }: { decisionId: string }) =>
    m.reconcileDiscordDeliveries({ stateRoot, authority: auth, registry: registry(), componentTtlMs: TTL_MS, now: () => clock, send, decisionId });
  const sendSmoke = (extra: Json = {}) =>
    m.sendCutoverSmoke({ stateRoot, authority: auth, registry: registry(), repoKey: "bookshelf", reconcile, now: () => clock, ...extra });
  const touched: string[] = [];
  const click = (token: string, overrides: Json = {}) =>
    m.handleDiscordAuthoritativeInteraction({
      context: {
        channel: "discord",
        guildId: GUILD,
        senderId: HUMAN,
        conversationId: `channel:${CH_BOOKSHELF}`,
        interaction: { data: `ak:${token}`, namespace: "ak", payload: token, messageId: "1560000000000000001" },
        ...overrides,
      },
      authority: overrides.authority ?? auth,
      stateRoot,
      registry: registry(),
      consumeOptions: {
        github: forbidden("github", touched),
        answerGithub: forbidden("answerGithub", touched),
        deliver: () => {
          touched.push("deliver");
          throw new Error("deliver must not be used by a cutover smoke");
        },
      },
      now: () => clock,
    });
  const smokes = () => m.readActionInteractions(stateRoot).filter(m.isCutoverSmokeInteraction);
  return { m, stateRoot, sent, sendSmoke, click, smokes, touched };
}

function onlyButton(card: Card): Button {
  const buttons = card.presentation.blocks.flatMap((block) => block.buttons);
  expect(buttons).toHaveLength(1);
  return buttons[0]!;
}

describe("Discord cutover smoke decision", () => {
  it("refuses to mint unless Discord is the authority and the repository has a valid route", async () => {
    const telegram = await setup({ authority: TELEGRAM_AUTHORITY });
    expect(await telegram.sendSmoke()).toMatchObject({ result: "blocked", reasonCode: "discord-not-authoritative" });
    expect(telegram.smokes()).toEqual([]);
    expect(telegram.sent).toEqual([]);

    const discord = await setup();
    expect(await discord.sendSmoke({ repoKey: "mapalbum" })).toMatchObject({ result: "blocked", reasonCode: "discord-channel-unmapped" });
    expect(await discord.sendSmoke({ repoKey: "unknown" })).toMatchObject({ result: "blocked", reasonCode: "repo-not-in-registry" });
    expect(await discord.sendSmoke({ dryRun: true })).toMatchObject({ result: "would-send", channelId: CH_BOOKSHELF });
    expect(discord.smokes()).toEqual([]);
    expect(discord.sent).toEqual([]);
  });

  it("mints one canonical test-only decision and delivers one TEST ONLY card to the routed channel", async () => {
    const t = await setup();
    const result = await t.sendSmoke();
    expect(result).toMatchObject({ result: "delivered", repoKey: "bookshelf", channelId: CH_BOOKSHELF, messageId: "1560000000000000001", deliveryAttempt: 1 });
    const [interaction, ...rest] = t.smokes();
    expect(rest).toEqual([]);
    expect(interaction).toMatchObject({
      notificationEventType: "cutover-smoke",
      allowedActions: ["acknowledge"],
      issueNumber: null,
      repoKey: "bookshelf",
      state: "pending",
      telegramMessageReference: { provider: "discord", messageId: "pending" },
    });
    expect(result.decisionId).toBe(t.m.decisionIdForInteraction(interaction));
    expect(t.sent).toHaveLength(1);
    const card = t.sent[0]!.card;
    expect(t.sent[0]!.channelId).toBe(CH_BOOKSHELF);
    expect(card.message).toContain("CUTOVER SMOKE / TEST ONLY");
    expect(card.message).toContain("🧪 カットオーバー確認 / テスト専用");
    expect(card.message).toContain("判断種別: `cutover-smoke`");
    expect(card.message).not.toContain("Issue:");
    expect(card.components).toBeUndefined();
    const button = onlyButton(card);
    expect(button.label).toBe("🧪 確認（テスト専用）");
    expect(button.value).toMatch(/^ak:[A-Za-z0-9_-]+$/);
    expect(button.url).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(button.value!.slice(3));
  });

  it("allows only one pending smoke at a time", async () => {
    const t = await setup();
    const first = await t.sendSmoke();
    expect(await t.sendSmoke()).toMatchObject({ result: "blocked", reasonCode: "cutover-smoke-already-pending", decisionIds: [first.decisionId] });
    expect(t.smokes()).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
  });

  it("acknowledges exactly once through the real Discord consume path with no business effect", async () => {
    const t = await setup();
    const { decisionId } = await t.sendSmoke();
    const token = onlyButton(t.sent[0]!.card).value!.slice(3);

    const first = await t.click(token);
    expect(first).toMatchObject({ result: "smoke-acknowledged", consumed: true, mutated: true, decisionId });
    expect(first.ack).toContain("TEST ONLY");
    const [interaction] = t.smokes();
    expect(interaction).toMatchObject({ state: "consumed", resultAction: "acknowledge", acknowledgedVia: "Discord" });
    expect(t.m.readDeliveryRecord(t.stateRoot, decisionId).attempts[0]).toMatchObject({ state: "resolved", resolution: "smoke-acknowledged" });

    const second = await t.click(token);
    expect(second).toMatchObject({ result: "already-consumed", consumed: false, mutated: false, ack: "Already processed" });
    expect(t.smokes()[0]?.consumedAt).toBe(interaction?.consumedAt);

    expect(t.touched).toEqual([]);
    await expect(fs.access(path.join(t.stateRoot, "dispatch-requests"))).rejects.toThrow();
    expect(t.m.readDeliveryAudit(t.stateRoot, decisionId).map((event: Json) => event.event)).toEqual([
      "delivered",
      "interaction-received",
      "consumed",
      "interaction-received",
      "already-consumed",
    ]);
  });

  it("rejects a non-allowed user, a wrong guild, another channel and a non-authoritative Discord without mutation", async () => {
    const t = await setup();
    await t.sendSmoke();
    const token = onlyButton(t.sent[0]!.card).value!.slice(3);
    expect(await t.click(token, { senderId: OTHER_USER })).toMatchObject({ reasonCode: "sender-not-allowed", mutated: false });
    expect(await t.click(token, { guildId: "1999999999999999999" })).toMatchObject({ reasonCode: "wrong-guild", mutated: false });
    expect(await t.click(token, { conversationId: `channel:${CH_IDEA}` })).toMatchObject({ reasonCode: "wrong-channel", mutated: false });
    expect(await t.click(token, { authority: TELEGRAM_AUTHORITY })).toMatchObject({ result: "not-authoritative", mutated: false, consumed: false });
    expect(await t.click("unknownCardToken0001")).toMatchObject({ result: "rejected", reasonCode: "unknown-delivery", mutated: false });
    expect(t.smokes()[0]?.state).toBe("pending");
    expect(t.touched).toEqual([]);
  });

  it("never runs a business action on a smoke and only consumes it via Discord", async () => {
    const t = await setup();
    await t.sendSmoke();
    const [interaction] = t.smokes();
    const touched: string[] = [];
    for (const action of ["approve", "reject", "decline", "defer", "merge", "reanalyze", "stop", "answer"]) {
      const result = await t.m.processHumanDecisionActionByDigest({
        stateRoot: t.stateRoot,
        tokenDigest: interaction.tokenDigest,
        callback: { action, senderId: HUMAN },
        trustedSenderIds: [HUMAN],
        transportLabel: "Discord",
        github: forbidden("github", touched),
      });
      expect(result).toMatchObject({ result: "rejected", reasonCode: "action-not-allowed", canonicalMutationAttempted: false, dispatchRequested: false });
    }
    const viaTelegram = await t.m.processHumanDecisionActionByDigest({
      stateRoot: t.stateRoot,
      tokenDigest: interaction.tokenDigest,
      callback: { action: "acknowledge", senderId: HUMAN },
      trustedSenderIds: [HUMAN],
      github: forbidden("github", touched),
    });
    expect(viaTelegram).toMatchObject({ result: "rejected", reasonCode: "cutover-smoke-discord-only" });
    expect(t.smokes()[0]?.state).toBe("pending");
    expect(touched).toEqual([]);
  });

  it("blocks rollback while pending and passes once acknowledged or cancelled", async () => {
    const acknowledged = await setup();
    const { decisionId } = await acknowledged.sendSmoke();
    expect(acknowledged.m.rollbackCheck(acknowledged.stateRoot)).toMatchObject({
      result: "BLOCK",
      unresolvedDiscordOrigin: 1,
      decisions: [{ decisionId, eventType: "cutover-smoke", issueNumber: null, actions: ["acknowledge"] }],
    });
    await acknowledged.click(onlyButton(acknowledged.sent[0]!.card).value!.slice(3));
    expect(acknowledged.m.rollbackCheck(acknowledged.stateRoot)).toMatchObject({ result: "PASS", unresolvedDiscordOrigin: 0 });

    const cancelled = await setup();
    await cancelled.sendSmoke();
    expect(cancelled.m.cancelPendingCutoverSmokeInteractions({ stateRoot: cancelled.stateRoot })).toHaveLength(1);
    expect(cancelled.smokes()[0]).toMatchObject({ state: "superseded", reasonCode: "cutover-smoke-cancelled" });
    expect(cancelled.m.rollbackCheck(cancelled.stateRoot)).toMatchObject({ result: "PASS" });
    expect(await cancelled.click(onlyButton(cancelled.sent[0]!.card).value!.slice(3))).toMatchObject({ consumed: false });
    expect(cancelled.smokes()[0]?.state).toBe("superseded");
  });

  it("cancel only supersedes an unresolved cutover smoke and leaves other decisions untouched", async () => {
    const t = await setup();
    const writeApproval = ["approve", "decline", "defer"].map((action) =>
      t.m.createActionInteraction({
        stateRoot: t.stateRoot,
        event: { repoKey: "bookshelf", githubRepo: "kyamada1928/BookShelf", issueNumber: 77, eventType: "approval-needed", claimRunId: "read-77", approvalContextDigest: "ctx-77", message: "Write approval" },
        telegramMessageReference: { provider: "discord", messageId: "pending" },
        allowedActions: [action],
      }),
    );
    await t.sendSmoke();
    const cancelled = t.m.cancelPendingCutoverSmokeInteractions({ stateRoot: t.stateRoot });
    expect(cancelled.map((entry: Json) => entry.notificationEventType)).toEqual(["cutover-smoke"]);
    for (const interaction of writeApproval) {
      expect(t.m.readActionInteractionByDigest({ stateRoot: t.stateRoot, tokenDigest: interaction.tokenDigest })).toMatchObject({ state: "pending", notificationEventType: "approval-needed" });
    }
    expect(t.m.cancelPendingCutoverSmokeInteractions({ stateRoot: t.stateRoot })).toEqual([]);

    const acknowledged = await setup();
    await acknowledged.sendSmoke();
    await acknowledged.click(onlyButton(acknowledged.sent[0]!.card).value!.slice(3));
    expect(acknowledged.m.cancelPendingCutoverSmokeInteractions({ stateRoot: acknowledged.stateRoot })).toEqual([]);
    expect(acknowledged.smokes()[0]?.state).toBe("consumed");
  });

  it("classifies a pending smoke as LIVE for quiescence without GitHub evidence", async () => {
    const t = await setup();
    await t.sendSmoke();
    expect(t.m.classifyHumanDecision(t.smokes()[0], {})).toMatchObject({ classification: "LIVE", reasonCode: "cutover-smoke-pending" });
  });

  it("CLI sends, reports status and cancels without printing tokens or digests", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    await writeAuthorityFile(stateRoot, "discord");
    const lines: string[] = [];
    const sent: Sent[] = [];
    const options = {
      readConfig: () => ({ schemaVersion: 1, stateRoot }),
      loadFleetRegistry: async () => registry(),
      env: { OPENCLAW_CONFIG_PATH: path.join(stateRoot, "missing-openclaw.json") },
      send: async ({ channelId, card }: Sent) => {
        sent.push({ channelId, card });
        return { ok: true, messageId: "1560000000000000077" };
      },
      stdout: { write: (line: string) => lines.push(line) },
      stderr: { write: (line: string) => lines.push(line) },
    };
    const rc = ["--runtime-config", "/unused/runtime.json"];
    expect(await m.main(["send", ...rc, "--repo-key", "bookshelf", "--dry-run"], options)).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ command: "send", result: "would-send", channelId: CH_BOOKSHELF });
    expect(sent).toEqual([]);

    expect(await m.main(["send", ...rc, "--repo-key", "bookshelf"], options)).toBe(0);
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ command: "send", result: "delivered", channelId: CH_BOOKSHELF, messageId: "1560000000000000077" });
    expect(sent).toHaveLength(1);
    expect(await m.main(["send", ...rc, "--repo-key", "bookshelf"], options)).toBe(2);
    expect(JSON.parse(lines[2] ?? "")).toMatchObject({ result: "blocked", reasonCode: "cutover-smoke-already-pending" });

    expect(await m.main(["status", ...rc], options)).toBe(0);
    const status = JSON.parse(lines[3] ?? "");
    expect(status.smokes).toEqual([expect.objectContaining({ state: "pending", repoKey: "bookshelf", deliveryAttempts: [expect.objectContaining({ state: "active", channelId: CH_BOOKSHELF })] })]);

    expect(await m.main(["cancel", ...rc], options)).toBe(0);
    expect(JSON.parse(lines[4] ?? "")).toMatchObject({ result: "cancelled" });
    expect(await m.main(["cancel", ...rc], options)).toBe(2);

    const [interaction] = m.readActionInteractions(stateRoot);
    const token = onlyButton(sent[0]!.card).value!.slice(3);
    const output = lines.join("");
    expect(output).not.toContain(token);
    expect(output).not.toContain(interaction.tokenDigest);
  });

  it("CLI refuses to mint under Telegram authority and reports usage errors by reason code only", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    await writeAuthorityFile(stateRoot, "telegram");
    const lines: string[] = [];
    const options = {
      readConfig: () => ({ schemaVersion: 1, stateRoot }),
      loadFleetRegistry: async () => registry(),
      send: async () => {
        throw new Error("must not send");
      },
      stdout: { write: (line: string) => lines.push(line) },
      stderr: { write: (line: string) => lines.push(line) },
    };
    expect(await m.main(["send", "--runtime-config", "/unused/runtime.json", "--repo-key", "bookshelf"], options)).toBe(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ result: "blocked", reasonCode: "discord-not-authoritative" });
    expect(m.readActionInteractions(stateRoot)).toEqual([]);
    expect(await m.main(["send", "--runtime-config", "/unused/runtime.json"], options)).toBe(1);
    expect(await m.main(["approve", "--runtime-config", "/unused/runtime.json"], options)).toBe(1);
    expect(lines.join("")).toMatch(/Usage/);
    const secret = "SECRET-TOKEN-VALUE";
    expect(await m.main(["status", "--runtime-config", "/x"], { ...options, readConfig: () => { throw new Error(secret); } })).toBe(1);
    expect(lines.join("")).not.toContain(secret);
  });
});
