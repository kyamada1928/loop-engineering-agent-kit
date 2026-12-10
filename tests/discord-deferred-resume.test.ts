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
const TELEGRAM_HUMAN = "8000000001";
const CH_BOOKSHELF = "1000000000000000008";
const CH_IDEA = "1000000000000000009";
const TTL_MS = 24 * 60 * 60 * 1000;
const REPO = "kyamada1928/BookShelf";

const DISCORD_AUTHORITY = { ok: true, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };
const TELEGRAM_AUTHORITY = { ok: true, authorityTransport: "telegram", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } };

type Json = Record<string, unknown>;
type Button = { label: string; value?: string; url?: string };
type Card = { message: string; presentation: { blocks: Array<{ buttons: Button[] }> } };
type Sent = { channelId: string; card: Card };
type Minted = Json & { token: string; tokenDigest: string; interactionId: string; allowedActions: string[] };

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

function registry(bookshelf: { state?: string; channelId?: string | null } = {}) {
  return {
    schemaVersion: 1,
    repositories: [
      repoEntry("bookshelf", "BookShelf", bookshelf.channelId === undefined ? CH_BOOKSHELF : bookshelf.channelId, bookshelf.state ?? "ACTIVE"),
      repoEntry("idea-foundry", "idea-foundry", CH_IDEA),
    ],
  };
}

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-deferred-resume-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fs.mkdir(stateRoot, { mode: 0o700 });
  return stateRoot;
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out[path.relative(root, full)] = await fs.readFile(full, "utf8");
    }
  }
  await walk(root);
  return out;
}

async function modules() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const bridge = await import("../scripts/telegram-actions/bridge.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const delivery = await import("../scripts/human-decision-transport/discord-delivery.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const authority = await import("../scripts/human-decision-transport/discord-authority.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const resume = await import("../scripts/human-decision-transport/deferred-resume.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const rollback = await import("../scripts/human-decision-transport/rollback-check.mjs");
  return { ...bridge, ...delivery, ...authority, ...resume, rollbackCheck: rollback.rollbackCheck, resumeMain: resume.main };
}

type M = Awaited<ReturnType<typeof modules>>;

function writeEvent(issueNumber: number, claimRunId: string, approvalContextDigest: string | null) {
  return {
    repoKey: "bookshelf",
    githubRepo: REPO,
    issueNumber,
    eventType: "approval-needed",
    claimRunId,
    approvalContextDigest,
    issueTitle: `Issue ${issueNumber}`,
    message: "Write approval required",
  };
}

function analyzedGithub(issueNumber: number, claimRunId: string, approvalContextDigest: string | null, touched: string[] = []) {
  return {
    getIssue: async () => ({ number: issueNumber, state: "OPEN", labels: ["agent:analyzed"] }),
    readOnlyClaim: async () => ({ state: "analyzed", runId: claimRunId, approvalContextDigest }),
    writeClaimExists: async () => false,
    updateTelegramMessage: async () => {},
    transitionLabels: async (args: Json) => { touched.push(`labels:${args.add}`); },
    listComments: async () => [],
    createComment: async () => { touched.push("comment"); return {}; },
  };
}

/**
 * Telegram-era write approval shaped like the live BookShelf case: a first card replaced by a resend,
 * then a second card deferred on Telegram (siblings superseded by the DEFER).
 */
async function mintTelegramEraDeferred(m: M, stateRoot: string, options: { issueNumber?: number; digest?: string | null } = {}) {
  const issueNumber = options.issueNumber ?? 55;
  const claimRunId = `read-${issueNumber}`;
  const digest = options.digest ?? null;
  const event = writeEvent(issueNumber, claimRunId, digest);
  const first = ["approve", "decline", "answer"].map((action) =>
    m.createActionInteraction({ stateRoot, event, telegramMessageReference: { provider: "telegram", messageId: "719" }, allowedActions: [action], now: new Date("2026-09-13T15:40:00.000Z") }),
  ) as Minted[];
  m.replacePendingActionInteractionsForEvent({ stateRoot, event, now: new Date("2026-09-26T07:30:00.000Z") });
  const second = ["approve", "decline", "answer", "defer"].map((action) =>
    m.createActionInteraction({ stateRoot, event, telegramMessageReference: { provider: "telegram", messageId: "853" }, allowedActions: [action], now: new Date("2026-09-26T07:30:00.000Z") }),
  ) as Minted[];
  const defer = second.find((interaction) => interaction.allowedActions[0] === "defer")!;
  const deferred = await m.processHumanDecisionActionByDigest({
    stateRoot,
    tokenDigest: defer.tokenDigest,
    callback: { action: "defer", senderId: TELEGRAM_HUMAN },
    trustedSenderIds: [TELEGRAM_HUMAN],
    github: analyzedGithub(issueNumber, claimRunId, digest),
    now: () => new Date("2026-09-26T07:36:17.775Z"),
  });
  expect(deferred).toMatchObject({ result: "deferred" });
  return { decisionId: m.decisionIdForInteraction(defer) as string, first, second, defer, event };
}

function evidenceFor(issueNumber: number, claimRunId: string, digest: string | null, overrides: Json = {}) {
  return {
    issue: { number: issueNumber, state: "OPEN", labels: ["agent:analyzed"] },
    readOnlyClaim: { state: "analyzed", runId: claimRunId, approvalContextDigest: digest },
    writeClaim: null,
    writeClaimExists: false,
    pullRequest: null,
    implementationPullRequests: [],
    ...overrides,
  };
}

async function setup(options: { authority?: Json; digest?: string | null; registry?: Json; sendOk?: boolean } = {}) {
  const m = await modules();
  const stateRoot = await tempState();
  const auth = options.authority ?? DISCORD_AUTHORITY;
  const digest = options.digest ?? null;
  const fixture = await mintTelegramEraDeferred(m, stateRoot, { digest });
  const clock = { now: new Date("2026-09-28T13:00:00.000Z") };
  const sent: Sent[] = [];
  let sendOk = options.sendOk ?? true;
  const send = async ({ channelId, card }: Sent) => {
    sent.push({ channelId, card });
    return sendOk ? { ok: true, messageId: `15600000000000000${String(sent.length).padStart(2, "0")}` } : { ok: false };
  };
  const state = { evidence: evidenceFor(55, "read-55", digest) as Json };
  const reconcile = ({ decisionId }: { decisionId?: string } = {}) =>
    m.reconcileDiscordDeliveries({ stateRoot, authority: auth, registry: registry(), componentTtlMs: TTL_MS, now: () => clock.now, send, decisionId });
  const resume = (extra: Json = {}) =>
    m.resumeDeferredDecision({
      stateRoot,
      authority: auth,
      registry: options.registry ?? registry(),
      decisionId: fixture.decisionId,
      collectEvidence: async () => state.evidence,
      reconcile,
      now: () => clock.now,
      ...extra,
    });
  const group = () => m.readActionInteractions(stateRoot).filter((interaction: Json) => m.decisionIdForInteraction(interaction) === fixture.decisionId);
  const click = (token: string, consumeOptions: Json = {}, overrides: Json = {}) =>
    m.handleDiscordAuthoritativeInteraction({
      context: {
        channel: "discord",
        guildId: GUILD,
        senderId: HUMAN,
        conversationId: `channel:${CH_BOOKSHELF}`,
        interaction: { data: `ak:${token}`, namespace: "ak", payload: token, messageId: "1560000000000000001" },
        ...overrides,
      },
      authority: auth,
      stateRoot,
      registry: registry(),
      consumeOptions,
      now: () => clock.now,
    });
  return {
    m,
    stateRoot,
    fixture,
    sent,
    state,
    clock,
    resume,
    reconcile,
    group,
    click,
    setSendOk: (value: boolean) => { sendOk = value; },
  };
}

function buttonToken(card: Card, label: string): string {
  const button = card.presentation.blocks.flatMap((block) => block.buttons).find((entry) => entry.label === label);
  if (!button?.value) throw new Error(`button ${label} missing`);
  return button.value.slice(3);
}

describe("canonical deferred resume", () => {
  it("resumes a valid Telegram-era DEFERRED decision as one new Discord generation with the same identity", async () => {
    const t = await setup();
    const before = t.group();
    const result = await t.resume();
    expect(result).toMatchObject({
      result: "resumed",
      decisionId: t.fixture.decisionId,
      repository: REPO,
      repoKey: "bookshelf",
      issueNumber: 55,
      pullRequestNumber: null,
      decisionType: "write-approval",
      analysisRunId: "read-55",
      fingerprint: { approvalContextDigest: null, expectedHeadSha: null },
      previousGeneration: { generation: 1, outcome: "deferred", deferredInteractionId: t.fixture.defer.interactionId, deferredAt: "2026-09-26T07:36:17.775Z", actions: ["answer", "approve", "decline", "defer"] },
      newGeneration: { generation: 2, actions: ["answer", "approve", "decline", "defer"] },
      eligibility: { reasonCode: "same-subject-same-analysis", mode: "redeliver-same-subject" },
      target: { transport: "discord", channelId: CH_BOOKSHELF },
      delivery: { result: "delivered", deliveryAttempt: 1, state: "active", channelId: CH_BOOKSHELF },
    });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.channelId).toBe(CH_BOOKSHELF);
    expect(t.sent[0]!.card.message).toContain(`判断ID: \`${t.fixture.decisionId}\``);
    expect(t.sent[0]!.card.message).toContain("Issue: #55");

    // Same decision id on every member of the new generation (no second logical decision).
    const fresh = t.group().filter((interaction: Json) => interaction.state === "pending");
    expect(fresh).toHaveLength(4);
    for (const member of fresh) {
      expect(t.m.decisionIdForInteraction(member)).toBe(t.fixture.decisionId);
      expect(member).toMatchObject({ decisionGeneration: 2, notificationDeliveryKey: "read-55", approvalContextDigest: null, repoKey: "bookshelf", issueNumber: 55, notificationEventType: "approval-needed", telegramMessageReference: { provider: "discord", messageId: "pending" } });
      expect(member.resumedFrom).toEqual({ resumeId: result.resumeId, interactionId: t.fixture.defer.interactionId, generation: 1 });
    }
    expect(new Set(t.group().map((interaction: Json) => t.m.decisionIdForInteraction(interaction)))).toEqual(new Set([t.fixture.decisionId]));

    // Fresh interaction ids and canonical token digests; fresh opaque Discord tokens.
    const oldIds = new Set(before.map((interaction: Json) => interaction.interactionId));
    const oldDigests = new Set(before.map((interaction: Json) => interaction.tokenDigest));
    for (const member of fresh) {
      expect(oldIds.has(member.interactionId)).toBe(false);
      expect(oldDigests.has(member.tokenDigest)).toBe(false);
    }
    const approveToken = buttonToken(t.sent[0]!.card, "✅ 実装を承認");
    for (const minted of [...t.fixture.first, ...t.fixture.second]) expect(approveToken).not.toBe(minted.token);
    expect(result.newGeneration.interactionIds).toEqual(fresh.map((member: Json) => member.interactionId).sort());
  });

  it("keeps the old generation as auditable history and exactly one actionable generation", async () => {
    const t = await setup();
    const result = await t.resume();
    const byId = new Map(t.group().map((interaction: Json) => [interaction.interactionId, interaction]));
    const deferred = byId.get(t.fixture.defer.interactionId)!;
    expect(deferred).toMatchObject({
      state: "superseded",
      reasonCode: "deferred-resumed",
      deferredAt: "2026-09-26T07:36:17.775Z",
      resultAction: "defer",
      authorityGranted: false,
      authorityDenied: false,
      deferredBinding: { repositoryOwner: "kyamada1928", repositoryName: "BookShelf", issueNumber: 55, approvalContextDigest: null, notificationEventType: "approval-needed" },
      telegramMessageReference: { provider: "telegram", messageId: "853" },
      deferredResume: {
        resumeId: result.resumeId,
        previousState: "deferred",
        trigger: "operator",
        authorityTransport: "discord",
        eligibilityReasonCode: "same-subject-same-analysis",
        analysisRunId: "read-55",
        previousGeneration: { generation: 1, deferredInteractionId: t.fixture.defer.interactionId, deferredAt: "2026-09-26T07:36:17.775Z" },
        newGeneration: { generation: 2, interactionIds: result.newGeneration.interactionIds },
      },
    });
    for (const sibling of t.fixture.second.filter((interaction) => interaction.allowedActions[0] !== "defer")) {
      expect(byId.get(sibling.interactionId)).toMatchObject({ state: "superseded", reasonCode: "deferred" });
    }
    for (const replaced of t.fixture.first) expect(byId.get(replaced.interactionId)).toMatchObject({ state: "replaced", reasonCode: "notification-resent" });

    const actionable = t.m.actionableCanonicalDecisions(t.stateRoot).filter((decision: Json) => decision.decisionId === t.fixture.decisionId);
    expect(actionable).toHaveLength(1);
    expect(actionable[0].members.every((member: Json) => member.decisionGeneration === 2)).toBe(true);
    const record = t.m.readDeliveryRecord(t.stateRoot, t.fixture.decisionId);
    expect(record.attempts.filter((attempt: Json) => attempt.state === "active")).toHaveLength(1);

    const audit = t.m.readDeliveryAudit(t.stateRoot, t.fixture.decisionId);
    expect(audit.map((event: Json) => event.event)).toEqual(["deferred-resumed", "delivered"]);
    expect(audit[0]).toMatchObject({
      event: "deferred-resumed",
      decisionId: t.fixture.decisionId,
      transport: "discord",
      repoKey: "bookshelf",
      channelId: CH_BOOKSHELF,
      reasonCode: "same-subject-same-analysis",
      result: "resumed",
      resume: {
        resumeId: result.resumeId,
        trigger: "operator",
        authorityTransport: "discord",
        repository: REPO,
        issueNumber: 55,
        decisionType: "write-approval",
        analysisRunId: "read-55",
        previousGeneration: { generation: 1, outcome: "deferred", authorityGranted: false, authorityDenied: false, deferredAt: "2026-09-26T07:36:17.775Z" },
        newGeneration: { generation: 2, interactionIds: result.newGeneration.interactionIds },
      },
    });
  });

  it("dry-run validates fully, reports the plan and writes nothing, sends nothing and prints no digests", async () => {
    const t = await setup();
    const before = await snapshot(t.stateRoot);
    const result = await t.resume({ dryRun: true });
    expect(result).toMatchObject({
      result: "would-resume",
      decisionId: t.fixture.decisionId,
      repository: REPO,
      issueNumber: 55,
      previousGeneration: { generation: 1, outcome: "deferred" },
      newGeneration: { generation: 2 },
      eligibility: { reasonCode: "same-subject-same-analysis" },
      target: { transport: "discord", channelId: CH_BOOKSHELF },
    });
    expect(await snapshot(t.stateRoot)).toEqual(before);
    expect(t.sent).toEqual([]);
    const serialized = JSON.stringify(result);
    for (const interaction of t.group()) expect(serialized).not.toContain(interaction.tokenDigest);
  });

  it("a second resume is idempotent: already-resumed, no new member, no card, no write", async () => {
    const t = await setup();
    const first = await t.resume();
    const after = await snapshot(t.stateRoot);
    const second = await t.resume();
    expect(second).toMatchObject({
      result: "already-resumed",
      decisionId: t.fixture.decisionId,
      resumeId: first.resumeId,
      newGeneration: { generation: 2 },
      delivery: { state: "active", deliveryAttempt: 1, channelId: CH_BOOKSHELF },
    });
    expect(await t.resume({ dryRun: true })).toMatchObject({ result: "already-resumed" });
    expect(await snapshot(t.stateRoot)).toEqual(after);
    expect(t.sent).toHaveLength(1);
  });

  it("refuses without Discord authority or a valid active Fleet route", async () => {
    const telegram = await setup({ authority: TELEGRAM_AUTHORITY });
    const before = await snapshot(telegram.stateRoot);
    expect(await telegram.resume()).toMatchObject({ result: "blocked", reasonCode: "discord-not-authoritative" });
    expect(await telegram.resume({ authority: { ok: false, reasonCode: "human-decision-authority-invalid" } })).toMatchObject({ result: "blocked", reasonCode: "discord-not-authoritative" });
    expect(await snapshot(telegram.stateRoot)).toEqual(before);

    const t = await setup();
    const snap = await snapshot(t.stateRoot);
    expect(await t.resume({ registry: registry({ state: "PAUSED" }) })).toMatchObject({ result: "blocked", reasonCode: "repo-not-active" });
    expect(await t.resume({ registry: registry({ channelId: null }) })).toMatchObject({ result: "blocked", reasonCode: "discord-channel-unmapped" });
    expect(await t.resume({ registry: { schemaVersion: 1, repositories: [repoEntry("bookshelf", "BookShelf", CH_BOOKSHELF), repoEntry("other", "Other", CH_BOOKSHELF)] } })).toMatchObject({ result: "blocked", reasonCode: "discord-channel-shared" });
    expect(await t.resume({ registry: { schemaVersion: 1, repositories: [{ ...repoEntry("bookshelf", "BookShelf", CH_BOOKSHELF), identity: "kyamada1928/Other" }] } })).toMatchObject({ result: "blocked", reasonCode: "route-repository-mismatch" });
    expect(await t.resume({ registry: {} })).toMatchObject({ result: "blocked", reasonCode: "fleet-route-invalid" });
    expect(await t.resume({ decisionId: "hd_not-a-decision" })).toMatchObject({ result: "blocked", reasonCode: "decision-id-invalid" });
    expect(await t.resume({ decisionId: `hd_${"0".repeat(40)}` })).toMatchObject({ result: "blocked", reasonCode: "decision-not-found" });
    expect(await snapshot(t.stateRoot)).toEqual(snap);
    expect([...telegram.sent, ...t.sent]).toEqual([]);
  });

  it("refuses a stale, missing or superseded analysis and a drifted fingerprint", async () => {
    const t = await setup();
    const before = await snapshot(t.stateRoot);
    const cases: Array<[Json, string]> = [
      [{ readOnlyClaim: null }, "analysis-missing"],
      [{ readOnlyClaim: { state: "running", runId: "read-55" } }, "analysis-missing"],
      [{ readOnlyClaim: { state: "analyzed", runId: "read-55-newer", approvalContextDigest: null } }, "analysis-superseded"],
      [{ issue: { number: 55, state: "CLOSED", labels: ["agent:analyzed"] } }, "issue-not-analyzed"],
      [{ issue: { number: 55, state: "OPEN", labels: ["agent:write-approved"] } }, "issue-not-analyzed"],
      [{ issue: { number: 55, state: "OPEN", labels: ["agent:analyzed", "agent:blocked"] } }, "subject-not-valid"],
      [{ writeClaimExists: true }, "write-claim-exists"],
      [{ implementationPullRequests: [{ number: 60, state: "OPEN" }] }, "implementation-pr-exists"],
      [{ implementationPullRequests: [{ number: 60, state: "MERGED" }] }, "implementation-pr-exists"],
    ];
    for (const [override, reasonCode] of cases) {
      t.state.evidence = evidenceFor(55, "read-55", null, override);
      expect(await t.resume()).toMatchObject({ result: "blocked", reasonCode });
    }
    t.state.evidence = evidenceFor(55, "read-55", null, { implementationPullRequests: [{ number: 59, state: "CLOSED" }] });
    expect(await t.resume({ dryRun: true })).toMatchObject({ result: "would-resume" });
    expect(await t.resume({ collectEvidence: async () => { throw new Error("gh failed"); } })).toMatchObject({ result: "blocked", reasonCode: "evidence-unavailable" });
    expect(await snapshot(t.stateRoot)).toEqual(before);

    const bound = await setup({ digest: "ctx-55" });
    const boundBefore = await snapshot(bound.stateRoot);
    bound.state.evidence = evidenceFor(55, "read-55", "ctx-56");
    expect(await bound.resume()).toMatchObject({ result: "blocked", reasonCode: "analysis-fingerprint-drift" });
    bound.state.evidence = evidenceFor(55, "read-55", null);
    expect(await bound.resume()).toMatchObject({ result: "blocked", reasonCode: "analysis-fingerprint-drift" });
    expect(await snapshot(bound.stateRoot)).toEqual(boundBefore);
    bound.state.evidence = evidenceFor(55, "read-55", "ctx-55");
    expect(await bound.resume()).toMatchObject({ result: "resumed", fingerprint: { approvalContextDigest: "ctx-55" } });
    expect([...t.sent]).toEqual([]);
  });

  it("refuses decisions that were approved, declined, never deferred or already cancelled", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const evidence = async () => evidenceFor(60, "read-60", null);
    const resumeFor = (decisionId: string) => m.resumeDeferredDecision({ stateRoot, authority: DISCORD_AUTHORITY, registry: registry(), decisionId, collectEvidence: evidence, reconcile: async () => { throw new Error("must not deliver"); } });
    const mint = (issueNumber: number) =>
      ["approve", "decline", "answer", "defer"].map((action) =>
        m.createActionInteraction({ stateRoot, event: writeEvent(issueNumber, `read-${issueNumber}`, null), telegramMessageReference: { provider: "telegram", messageId: "900" }, allowedActions: [action] }),
      ) as Minted[];
    const consume = async (member: Minted, action: string, issueNumber: number) =>
      m.processHumanDecisionActionByDigest({ stateRoot, tokenDigest: member.tokenDigest, callback: { action, senderId: TELEGRAM_HUMAN }, trustedSenderIds: [TELEGRAM_HUMAN], github: analyzedGithub(issueNumber, `read-${issueNumber}`, null) });

    const approved = mint(60);
    expect(await consume(approved[0]!, "approve", 60)).toMatchObject({ result: "approved" });
    expect(await resumeFor(m.decisionIdForInteraction(approved[0]))).toMatchObject({ result: "blocked", reasonCode: "decision-terminal", states: ["consumed"] });

    const declined = mint(61);
    expect(await consume(declined[1]!, "decline", 61)).toMatchObject({ result: "declined" });
    expect(await resumeFor(m.decisionIdForInteraction(declined[0]))).toMatchObject({ result: "blocked", reasonCode: "decision-terminal" });

    const pending = mint(62);
    expect(await resumeFor(m.decisionIdForInteraction(pending[0]))).toMatchObject({ result: "blocked", reasonCode: "decision-already-actionable" });

    const replaced = mint(63);
    m.replacePendingActionInteractionsForEvent({ stateRoot, event: writeEvent(63, "read-63", null) });
    expect(await resumeFor(m.decisionIdForInteraction(replaced[0]))).toMatchObject({ result: "blocked", reasonCode: "not-deferred" });

    // A consumed ANSWER does not decide: DEFER after ANSWER stays resumable.
    const answered = mint(64);
    const answerOnly = await m.processHumanDecisionActionByDigest({ stateRoot, tokenDigest: answered[2]!.tokenDigest, callback: { action: "answer", senderId: TELEGRAM_HUMAN }, trustedSenderIds: [TELEGRAM_HUMAN], github: analyzedGithub(64, "read-64", null) });
    expect(answerOnly).toMatchObject({ interactionState: "consumed" });
    expect(await consume(answered[3]!, "defer", 64)).toMatchObject({ result: "deferred" });
    const answeredResume = await m.resumeDeferredDecision({ stateRoot, authority: DISCORD_AUTHORITY, registry: registry(), decisionId: m.decisionIdForInteraction(answered[0]), collectEvidence: async () => evidenceFor(64, "read-64", null), reconcile: async () => ({}), dryRun: true });
    expect(answeredResume).toMatchObject({ result: "would-resume", newGeneration: { actions: ["approve", "decline", "defer"] } });
  });

  it("fails closed on an ambiguous group (pending members next to DEFERRED, two DEFERRED members, another pending decision for the subject)", async () => {
    const t = await setup();
    const extra = t.m.createActionInteraction({ stateRoot: t.stateRoot, event: t.fixture.event, telegramMessageReference: { provider: "telegram", messageId: "900" }, allowedActions: ["approve"] }) as Minted;
    expect(await t.resume()).toMatchObject({ result: "blocked", reasonCode: "actionable-generation-exists" });
    const extraDefer = t.m.createActionInteraction({ stateRoot: t.stateRoot, event: t.fixture.event, telegramMessageReference: { provider: "telegram", messageId: "900" }, allowedActions: ["defer"] }) as Minted;
    await t.m.processHumanDecisionActionByDigest({ stateRoot: t.stateRoot, tokenDigest: extraDefer.tokenDigest, callback: { action: "defer", senderId: TELEGRAM_HUMAN }, trustedSenderIds: [TELEGRAM_HUMAN], github: analyzedGithub(55, "read-55", null) });
    expect(t.group().filter((interaction: Json) => interaction.state === "deferred")).toHaveLength(2);
    expect(t.group().find((interaction: Json) => interaction.interactionId === extra.interactionId)).toMatchObject({ state: "superseded" });
    expect(await t.resume()).toMatchObject({ result: "blocked", reasonCode: "ambiguous-decision-state" });

    const other = await setup();
    other.m.createActionInteraction({ stateRoot: other.stateRoot, event: writeEvent(55, "read-55-newer", null), telegramMessageReference: { provider: "discord", messageId: "pending" }, allowedActions: ["approve"] });
    expect(await other.resume()).toMatchObject({ result: "blocked", reasonCode: "subject-has-other-pending-decision" });

    const unknown = await setup();
    const file = path.join(unknown.stateRoot, "notifications", "actions", unknown.fixture.first[0]!.tokenDigest.slice(0, 2), unknown.fixture.first[0]!.tokenDigest, "interaction.json");
    const raw = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...raw, state: "mystery" }));
    expect(await unknown.resume()).toMatchObject({ result: "blocked", reasonCode: "ambiguous-decision-state" });
    expect([...t.sent, ...other.sent, ...unknown.sent]).toEqual([]);
  });

  it("a delivery failure leaves a consistent, recoverable resumed generation (reconcile delivers exactly one card later)", async () => {
    const t = await setup({ sendOk: false });
    const result = await t.resume();
    expect(result).toMatchObject({ result: "resumed-delivery-pending", reasonCode: "discord-send-failed", delivery: { result: "failed", state: "none" } });
    expect(t.group().filter((interaction: Json) => interaction.state === "pending")).toHaveLength(4);
    expect(t.m.rollbackCheck(t.stateRoot)).toMatchObject({ result: "BLOCK" });
    expect(await t.resume()).toMatchObject({ result: "already-resumed", delivery: { state: "none" } });
    t.setSendOk(true);
    const reconciled = await t.reconcile();
    expect(reconciled.deliveries).toEqual([expect.objectContaining({ decisionId: t.fixture.decisionId, result: "redelivered", deliveryAttempt: 2 })]);
    expect((await t.reconcile()).deliveries).toEqual([expect.objectContaining({ result: "active", deliveryAttempt: 2 })]);
    expect(t.group().filter((interaction: Json) => interaction.state === "pending")).toHaveLength(4);
    const record = t.m.readDeliveryRecord(t.stateRoot, t.fixture.decisionId);
    expect(record.attempts.map((attempt: Json) => attempt.state)).toEqual(["failed", "active"]);
  });

  it("a crash mid-mint never exposes a partial card, and a re-run completes the same generation without duplicates", async () => {
    const t = await setup();
    let writes = 0;
    await expect(t.resume({ onStep: (step: string) => { if (step === "member-written" && ++writes === 2) throw new Error("crash"); } })).rejects.toThrow("crash");
    expect(t.group().filter((interaction: Json) => interaction.state === "pending")).toHaveLength(2);
    expect(t.group().find((interaction: Json) => interaction.interactionId === t.fixture.defer.interactionId)).toMatchObject({ state: "deferred" });
    expect(t.m.actionableCanonicalDecisions(t.stateRoot)).toEqual([]);
    expect((await t.reconcile()).deliveries).toEqual([]);
    expect(t.m.rollbackCheck(t.stateRoot)).toMatchObject({ result: "PASS" });
    expect(t.sent).toEqual([]);

    expect(await t.resume({ dryRun: true })).toMatchObject({ result: "would-complete-resume" });
    const completed = await t.resume();
    expect(completed).toMatchObject({ result: "resumed", newGeneration: { generation: 2 } });
    const pending = t.group().filter((interaction: Json) => interaction.state === "pending");
    expect(pending.map((interaction: Json) => (interaction.allowedActions as string[])[0]).sort()).toEqual(["answer", "approve", "decline", "defer"]);
    expect(completed.newGeneration.interactionIds).toEqual(pending.map((interaction: Json) => interaction.interactionId).sort());
    expect(t.sent).toHaveLength(1);
  });

  it("a crash after commit is recovered by reconcile and re-run (audit backfilled once, one active card)", async () => {
    const t = await setup();
    await expect(t.resume({ onStep: (step: string) => { if (step === "committed") throw new Error("crash"); } })).rejects.toThrow("crash");
    expect(t.m.readDeliveryAudit(t.stateRoot, t.fixture.decisionId)).toEqual([]);
    expect(await t.resume()).toMatchObject({ result: "already-resumed", delivery: { state: "none" } });
    expect(await t.resume()).toMatchObject({ result: "already-resumed" });
    expect(t.m.readDeliveryAudit(t.stateRoot, t.fixture.decisionId).map((event: Json) => event.event)).toEqual(["deferred-resumed"]);
    await t.reconcile();
    await t.reconcile();
    expect(t.sent).toHaveLength(1);

    // Crash between Discord send and activation: the orphaned attempt is abandoned and never consumes.
    const recordFile = path.join(t.stateRoot, "notifications", "discord-deliveries", t.fixture.decisionId, "delivery.json");
    const record = JSON.parse(await fs.readFile(recordFile, "utf8"));
    record.attempts[0].state = "sending";
    record.activeAttempt = null;
    await fs.writeFile(recordFile, JSON.stringify(record));
    const orphanToken = buttonToken(t.sent[0]!.card, "✅ 実装を承認");
    await t.reconcile();
    const after = t.m.readDeliveryRecord(t.stateRoot, t.fixture.decisionId);
    expect(after.attempts.map((attempt: Json) => attempt.state)).toEqual(["abandoned", "active"]);
    expect(t.sent).toHaveLength(2);
    expect(await t.click(orphanToken)).toMatchObject({ reasonCode: "stale-delivery", mutated: false, consumed: false });
    expect(t.group().filter((interaction: Json) => interaction.state === "pending")).toHaveLength(4);
    expect(new Set(t.group().filter((interaction: Json) => interaction.state === "pending").map((interaction: Json) => interaction.decisionGeneration))).toEqual(new Set([2]));
  });

  it("old Telegram buttons stay NOT_AUTHORITATIVE and no Telegram card is sent", async () => {
    const t = await setup();
    const beforeResume = await snapshot(t.stateRoot);
    await t.resume();
    const afterResume = await snapshot(t.stateRoot);
    const written = Object.keys(afterResume).filter((file) => afterResume[file] !== beforeResume[file]);
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((file) => file.startsWith("notifications/actions/") || file.startsWith("notifications/discord-deliveries/"))).toBe(true);
    const runtimeConfigPath = path.join(path.dirname(t.stateRoot), "runtime.json");
    await fs.writeFile(runtimeConfigPath, `${JSON.stringify({ schemaVersion: 1, repoKey: "bookshelf", stateRoot: t.stateRoot })}\n`, { mode: 0o600 });
    await fs.mkdir(path.join(t.stateRoot, "human-decision"), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(t.stateRoot, "human-decision", "authority.json"), `${JSON.stringify({ schemaVersion: 1, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } })}\n`, { mode: 0o600 });
    const before = await snapshot(path.join(t.stateRoot, "notifications", "actions"));
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const actionHandler = vi.fn();
    for (const old of [t.fixture.defer, ...t.fixture.second, ...t.fixture.first]) {
      const result = await handleOpenClawTelegramCallback({
        event: { callbackData: `ak:${old.token}`, senderId: TELEGRAM_HUMAN },
        ctx: { channelId: "telegram", senderId: TELEGRAM_HUMAN },
        openclawConfig: { channels: { telegram: { allowFrom: [`telegram:${TELEGRAM_HUMAN}`] } } },
        runtimeConfigPath,
        actionHandler,
      });
      expect(result).toMatchObject({ handled: true, reasonCode: "telegram-not-authoritative", result: { result: "not-authoritative", mutated: false, consume: false } });
    }
    expect(actionHandler).not.toHaveBeenCalled();
    expect(await snapshot(path.join(t.stateRoot, "notifications", "actions"))).toEqual(before);
    expect(t.sent.map((entry) => entry.channelId)).toEqual([CH_BOOKSHELF]);
  });

  it("an old Discord card of the deferred generation stays resolved and never consumes the resumed generation", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const sent: Sent[] = [];
    const clock = new Date("2026-09-28T13:00:00.000Z");
    const send = async ({ channelId, card }: Sent) => {
      sent.push({ channelId, card });
      return { ok: true, messageId: `15600000000000001${sent.length}` };
    };
    const reconcile = ({ decisionId }: { decisionId?: string } = {}) =>
      m.reconcileDiscordDeliveries({ stateRoot, authority: DISCORD_AUTHORITY, registry: registry(), componentTtlMs: TTL_MS, now: () => clock, send, decisionId });
    const members = ["approve", "decline", "defer"].map((action) =>
      m.createActionInteraction({ stateRoot, event: writeEvent(70, "read-70", "ctx-70"), telegramMessageReference: { provider: "discord", messageId: "pending" }, allowedActions: [action] }),
    ) as Minted[];
    const decisionId = m.decisionIdForInteraction(members[0]);
    await reconcile();
    const click = (card: Card, label: string, github: Json) =>
      m.handleDiscordAuthoritativeInteraction({
        context: { channel: "discord", guildId: GUILD, senderId: HUMAN, conversationId: `channel:${CH_BOOKSHELF}`, interaction: { data: `ak:${buttonToken(card, label)}`, namespace: "ak", payload: buttonToken(card, label), messageId: "1" } },
        authority: DISCORD_AUTHORITY,
        stateRoot,
        registry: registry(),
        consumeOptions: { github },
        now: () => clock,
      });
    const touched: string[] = [];
    expect(await click(sent[0]!.card, "⏸ 保留", analyzedGithub(70, "read-70", "ctx-70", touched))).toMatchObject({ result: "deferred", consumed: true });
    const resumed = await m.resumeDeferredDecision({ stateRoot, authority: DISCORD_AUTHORITY, registry: registry(), decisionId, collectEvidence: async () => evidenceFor(70, "read-70", "ctx-70"), reconcile, now: () => clock });
    expect(resumed).toMatchObject({ result: "resumed", previousGeneration: { generation: 1 }, newGeneration: { generation: 2 }, delivery: { result: "redelivered", deliveryAttempt: 2 } });
    expect(sent).toHaveLength(2);
    expect(await click(sent[0]!.card, "✅ 実装を承認", analyzedGithub(70, "read-70", "ctx-70", touched))).toMatchObject({ result: "already-consumed", mutated: false, consumed: false });
    expect(touched).toEqual([]);
    expect(m.actionableCanonicalDecisions(stateRoot)).toEqual([expect.objectContaining({ decisionId })]);
    expect(await click(sent[1]!.card, "✅ 実装を承認", analyzedGithub(70, "read-70", "ctx-70", touched))).toMatchObject({ result: "approved", consumed: true });
    expect(touched).toEqual(["labels:agent:write-approved", "comment"]);
  });

  it("rollback-check BLOCKS a resumed Telegram-era decision on Discord and PASSES again once it is resolved", async () => {
    const approve = await setup();
    expect(approve.m.rollbackCheck(approve.stateRoot)).toMatchObject({ result: "PASS", unresolvedDiscordOrigin: 0 });
    await approve.resume();
    const blocked = approve.m.rollbackCheck(approve.stateRoot);
    expect(blocked).toMatchObject({
      result: "BLOCK",
      reasonCode: "unresolved-discord-origin-decisions",
      unresolvedDiscordOrigin: 1,
      decisions: [{ decisionId: approve.fixture.decisionId, issueNumber: 55, eventType: "approval-needed", blocker: "resumed-generation", generation: 2 }],
    });
    const touched: string[] = [];
    const approved = await approve.click(buttonToken(approve.sent[0]!.card, "✅ 実装を承認"), { github: analyzedGithub(55, "read-55", null, touched) });
    expect(approved).toMatchObject({ result: "approved", consumed: true });
    expect(approve.m.rollbackCheck(approve.stateRoot)).toMatchObject({ result: "PASS", unresolvedDiscordOrigin: 0 });

    const decline = await setup();
    await decline.resume();
    expect(await decline.click(buttonToken(decline.sent[0]!.card, "❌ 却下"), { github: analyzedGithub(55, "read-55", null) })).toMatchObject({ result: "declined" });
    expect(decline.m.rollbackCheck(decline.stateRoot)).toMatchObject({ result: "PASS" });

    // DEFER again resolves the resumed generation; a later resume starts generation 3.
    const defer = await setup();
    const firstResume = await defer.resume();
    expect(await defer.click(buttonToken(defer.sent[0]!.card, "⏸ 保留"), { github: analyzedGithub(55, "read-55", null) })).toMatchObject({ result: "deferred" });
    expect(defer.m.rollbackCheck(defer.stateRoot)).toMatchObject({ result: "PASS" });
    const again = await defer.resume();
    expect(again).toMatchObject({ result: "resumed", previousGeneration: { generation: 2, outcome: "deferred" }, newGeneration: { generation: 3 } });
    expect(again.resumeId).not.toBe(firstResume.resumeId);
    expect(defer.group().find((interaction: Json) => interaction.interactionId === defer.fixture.defer.interactionId)).toMatchObject({ state: "superseded", reasonCode: "deferred-resumed", deferredResume: { resumeId: firstResume.resumeId } });
    expect(defer.m.rollbackCheck(defer.stateRoot)).toMatchObject({ result: "BLOCK", decisions: [expect.objectContaining({ blocker: "resumed-generation", generation: 3 })] });
    expect(defer.m.actionableCanonicalDecisions(defer.stateRoot)).toHaveLength(1);
  });

  it("leaves unrelated deferred decisions untouched", async () => {
    const t = await setup();
    const other = await mintTelegramEraDeferred(t.m, t.stateRoot, { issueNumber: 56 });
    const otherFiles = async () => {
      const out: Record<string, string> = {};
      for (const interaction of t.m.readActionInteractions(t.stateRoot).filter((entry: Json) => t.m.decisionIdForInteraction(entry) === other.decisionId)) {
        out[interaction.interactionId] = JSON.stringify(interaction);
      }
      return out;
    };
    const before = await otherFiles();
    expect(Object.keys(before)).toHaveLength(7);
    expect(await t.resume()).toMatchObject({ result: "resumed" });
    expect(await otherFiles()).toEqual(before);
    expect(t.m.actionableCanonicalDecisions(t.stateRoot).map((decision: Json) => decision.decisionId)).toEqual([t.fixture.decisionId]);
    await expect(fs.access(path.join(t.stateRoot, "notifications", "discord-deliveries", other.decisionId))).rejects.toThrow();
  });

  it("resumes a deferred merge approval only for the same PR, HEAD and write run", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const head = "a".repeat(40);
    const event = { repoKey: "bookshelf", githubRepo: REPO, issueNumber: 80, pullRequestNumber: 81, expectedHeadSha: head, approvalContextDigest: "ctx-80", claimRunId: "write-80", message: "Merge approval" };
    const merge = m.createMergeInteraction({ stateRoot, event, telegramMessageReference: { provider: "telegram", messageId: "901" } }) as Minted;
    const defer = m.createMergeInteraction({ stateRoot, event, telegramMessageReference: { provider: "telegram", messageId: "901" }, allowedActions: ["defer"] }) as Minted;
    const pr = { number: 81, state: "OPEN", headRefOid: head };
    const github = {
      getIssue: async () => ({ number: 80, state: "OPEN", labels: ["agent:pr-open"] }),
      getPullRequest: async () => pr,
      updateTelegramMessage: async () => {},
    };
    expect(await m.processHumanDecisionActionByDigest({ stateRoot, tokenDigest: defer.tokenDigest, callback: { action: "defer", senderId: TELEGRAM_HUMAN }, trustedSenderIds: [TELEGRAM_HUMAN], github })).toMatchObject({ result: "deferred" });
    const decisionId = m.decisionIdForInteraction(merge);
    const evidence = (overrides: Json = {}) => ({
      issue: { number: 80, state: "OPEN", labels: ["agent:pr-open"] },
      readOnlyClaim: null,
      writeClaim: { state: "pr-open", runId: "write-80", pullRequestNumber: 81, commitSha: head, approvalContextDigest: "ctx-80" },
      writeClaimExists: true,
      pullRequest: pr,
      implementationPullRequests: [],
      ...overrides,
    });
    const run = (overrides: Json = {}, dryRun = true) => m.resumeDeferredDecision({ stateRoot, authority: DISCORD_AUTHORITY, registry: registry(), decisionId, collectEvidence: async () => evidence(overrides), reconcile: async () => ({ deliveries: [] }), dryRun });
    expect(await run({ pullRequest: { ...pr, headRefOid: "b".repeat(40) } })).toMatchObject({ result: "blocked", reasonCode: "head-sha-changed" });
    expect(await run({ pullRequest: { ...pr, state: "MERGED" } })).toMatchObject({ result: "blocked", reasonCode: "pr-not-open" });
    expect(await run({ writeClaim: { state: "pr-open", runId: "write-81", pullRequestNumber: 81, commitSha: head, approvalContextDigest: "ctx-80" } })).toMatchObject({ result: "blocked", reasonCode: "analysis-superseded" });
    expect(await run({ issue: { number: 80, state: "OPEN", labels: ["agent:done"] } })).toMatchObject({ result: "blocked", reasonCode: "subject-not-valid" });
    expect(await run()).toMatchObject({ result: "would-resume", decisionType: "merge-approval", pullRequestNumber: 81, fingerprint: { approvalContextDigest: "ctx-80", expectedHeadSha: head }, newGeneration: { actions: ["defer", "merge"] } });
    expect(await run({}, false)).toMatchObject({ result: "resumed-delivery-pending" });
    const fresh = m.readActionInteractions(stateRoot).filter((interaction: Json) => interaction.state === "pending");
    expect(fresh).toHaveLength(2);
    for (const member of fresh) {
      expect(member.interactionId).toMatch(/^mi_/);
      expect(m.decisionIdForInteraction(member)).toBe(decisionId);
      expect(member).toMatchObject({ pullRequestNumber: 81, expectedHeadSha: head, reviewedHeadSha: head, approvalContextDigest: "ctx-80", notificationEventType: "pr-open" });
    }
  });

  it("CLI dry-run and resume print no tokens or digests; blocked exits 2; usage errors print a reason code only", async () => {
    const t = await setup();
    await fs.mkdir(path.join(t.stateRoot, "human-decision"), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(t.stateRoot, "human-decision", "authority.json"), `${JSON.stringify({ schemaVersion: 1, authorityTransport: "discord", discord: { guildId: GUILD, allowedUserIds: [HUMAN] } })}\n`, { mode: 0o600 });
    const lines: string[] = [];
    const options = {
      readConfig: () => ({ schemaVersion: 1, stateRoot: t.stateRoot }),
      loadFleetRegistry: async () => registry(),
      collectEvidence: async () => t.state.evidence,
      env: { OPENCLAW_CONFIG_PATH: path.join(t.stateRoot, "missing-openclaw.json") },
      send: async ({ channelId, card }: Sent) => {
        t.sent.push({ channelId, card });
        return { ok: true, messageId: "1560000000000000099" };
      },
      stdout: { write: (line: string) => lines.push(line) },
      stderr: { write: (line: string) => lines.push(line) },
    };
    const args = ["--runtime-config", "/unused/runtime.json", "--decision-id", t.fixture.decisionId];
    const before = await snapshot(t.stateRoot);
    expect(await t.m.resumeMain([...args, "--dry-run"], options)).toBe(0);
    expect(JSON.parse(lines[0]!)).toMatchObject({ check: "human-decision-resume-deferred", dryRun: true, result: "would-resume", target: { channelId: CH_BOOKSHELF } });
    expect(await snapshot(t.stateRoot)).toEqual(before);
    expect(t.sent).toEqual([]);
    expect(await t.m.resumeMain(args, options)).toBe(0);
    expect(JSON.parse(lines[1]!)).toMatchObject({ dryRun: false, result: "resumed", delivery: { result: "delivered", messageId: "1560000000000000099" } });
    expect(await t.m.resumeMain(args, options)).toBe(0);
    expect(JSON.parse(lines[2]!)).toMatchObject({ result: "already-resumed" });
    expect(t.sent).toHaveLength(1);
    t.state.evidence = evidenceFor(55, "read-55", null, { writeClaimExists: true });
    expect(await t.m.resumeMain(["--runtime-config", "/unused/runtime.json", "--decision-id", `hd_${"1".repeat(40)}`], options)).toBe(2);

    const output = lines.join("");
    for (const interaction of t.group()) expect(output).not.toContain(interaction.tokenDigest);
    for (const minted of [...t.fixture.first, ...t.fixture.second]) expect(output).not.toContain(minted.token);
    for (const button of t.sent[0]!.card.presentation.blocks.flatMap((block) => block.buttons)) {
      if (button.value) expect(output).not.toContain(button.value.slice(3));
    }

    const errors: string[] = [];
    const sink = { ...options, stdout: { write: (line: string) => errors.push(line) }, stderr: { write: (line: string) => errors.push(line) } };
    expect(await t.m.resumeMain(["--runtime-config", "/unused/runtime.json"], sink)).toBe(1);
    expect(await t.m.resumeMain([...args, "--force"], sink)).toBe(1);
    expect(errors.join("")).toMatch(/Usage/);
    const secret = "SECRET-TOKEN-VALUE";
    expect(await t.m.resumeMain(args, { ...sink, readConfig: () => { throw new Error(secret); } })).toBe(1);
    expect(errors.join("")).not.toContain(secret);
  });
});
