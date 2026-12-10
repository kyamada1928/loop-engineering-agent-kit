import { describe, expect, it } from "vitest";

describe("Discord human decision transport", () => {
  it("routes ACTIVE repoKey to Discord channel and fails closed on missing/shared mapping", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { resolveDiscordChannel } = await import("../scripts/human-decision-transport/routing.mjs");
    const registry = {
      repositories: [
        {
          repoKey: "bookshelf",
          identity: "kyamada1928/BookShelf",
          state: "ACTIVE",
          discordChannelId: "111111111111111111",
        },
        {
          repoKey: "idea-foundry",
          identity: "kyamada1928/idea-foundry",
          state: "ACTIVE",
          routing: { discordChannelId: "222222222222222222" },
        },
        {
          repoKey: "blocked-repo",
          identity: "kyamada1928/Blocked",
          state: "BLOCKED",
          discordChannelId: "333333333333333333",
        },
      ],
    };
    expect(resolveDiscordChannel({ registry, repoKey: "bookshelf" })).toMatchObject({
      ok: true,
      channelId: "111111111111111111",
    });
    expect(resolveDiscordChannel({ registry, repoKey: "missing" }).reasonCode).toBe("repo-not-in-registry");
    expect(resolveDiscordChannel({ registry, repoKey: "blocked-repo" }).reasonCode).toBe("repo-not-active");
    expect(
      resolveDiscordChannel({
        registry: {
          repositories: [
            { repoKey: "a", identity: "o/a", state: "ACTIVE", discordChannelId: "999999999999999999" },
            { repoKey: "b", identity: "o/b", state: "ACTIVE", discordChannelId: "999999999999999999" },
          ],
        },
        repoKey: "a",
      }).reasonCode,
    ).toBe("discord-channel-shared");
  });

  it("builds Write/Merge/Product cards with DEFER where allowed and preserves decision binding", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createDecisionEnvelope, buildDiscordDecisionCard } = await import("../scripts/human-decision-transport/index.mjs");
    const write = createDecisionEnvelope({
      decisionId: "ai_write_1",
      decisionType: "write-approval",
      repoKey: "bookshelf",
      repository: "kyamada1928/BookShelf",
      issueNumber: 55,
      analysisId: "analysis-55",
      actions: ["APPROVE", "DECLINE", "DEFER"],
      title: "Write",
    });
    const writeCard = buildDiscordDecisionCard({
      envelope: write,
      tokens: { APPROVE: "a".repeat(16), DECLINE: "b".repeat(16), DEFER: "c".repeat(16) },
      shadow: true,
    });
    expect(writeCard.message).toContain("SHADOW / NON-AUTHORITATIVE");
    expect(writeCard.message).toContain("判断ID: `ai_write_1`");
    expect(writeCard.message).toContain("分析ID: `analysis-55`");
    expect(writeCard.presentation.blocks[0].buttons.map((b: { label: string }) => b.label).join("\n")).toMatch(/保留/);
    expect(writeCard.presentation.blocks[0].buttons.every((b: { value?: string }) => !b.value || b.value.startsWith("ak:"))).toBe(true);

    const merge = createDecisionEnvelope({
      decisionId: "mi_merge_1",
      decisionType: "merge-approval",
      repoKey: "bookshelf",
      repository: "kyamada1928/BookShelf",
      pullRequestNumber: 9,
      expectedHeadSha: "deadbeef",
      actions: ["MERGE", "DEFER"],
    });
    const mergeCard = buildDiscordDecisionCard({
      envelope: merge,
      tokens: { MERGE: "m".repeat(16), DEFER: "d".repeat(16) },
    });
    expect(mergeCard.message).toContain("HEAD: `deadbeef`");
    expect(mergeCard.presentation.blocks[0].buttons.some((b: { label: string }) => b.label.includes("保留"))).toBe(true);

    const product = createDecisionEnvelope({
      decisionId: "DEC-PREVIEW-1",
      decisionType: "product-decision",
      repoKey: "bookshelf",
      repository: "kyamada1928/BookShelf",
      actions: ["APPROVE", "REJECT", "DEFER"],
      title: "Product",
    });
    const productCard = buildDiscordDecisionCard({
      envelope: product,
      tokens: { APPROVE: "p".repeat(16), REJECT: "r".repeat(16), DEFER: "f".repeat(16) },
    });
    expect(productCard.decisionId).toBe("DEC-PREVIEW-1");
  });

  it("enforces single authority and refuses Discord consume while Telegram is authority", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const mod = await import("../scripts/human-decision-transport/index.mjs");
    const {
      normalizeAuthorityConfig,
      isAuthoritativeInteraction,
      handleDiscordInteraction,
      assertTelegramMayMutate,
    } = mod;

    expect(() =>
      normalizeAuthorityConfig({ authorityTransports: ["telegram", "discord"] }),
    ).toThrow(/Dual authoritative/);

    const telegramAuthority = { authorityTransport: "telegram", discordEnabled: true };
    expect(isAuthoritativeInteraction("discord", telegramAuthority)).toBe(false);
    expect(isAuthoritativeInteraction("telegram", telegramAuthority)).toBe(true);

    let consumed = 0;
    const shadow = await handleDiscordInteraction({
      callbackData: `ak:${"t".repeat(24)}`,
      channelId: "111",
      interactionId: "ix-1",
      messageId: "msg-9",
      authorityConfig: telegramAuthority,
      decision: {
        decisionId: "ai_1",
        fingerprint: { analysisId: "a1" },
      },
      consumeDecision: async () => {
        consumed += 1;
        return { mutated: true };
      },
    });
    expect(shadow.result).toBe("not-authoritative");
    expect(shadow.mutated).toBe(false);
    expect(consumed).toBe(0);
    expect(shadow.ack).toMatch(/NOT_AUTHORITATIVE/);

    const telegramBlocked = assertTelegramMayMutate({ authorityTransport: "discord" });
    expect(telegramBlocked.allowed).toBe(false);

    let discordConsumed = 0;
    const authDiscord = await handleDiscordInteraction({
      callbackData: `ak:${"u".repeat(24)}`,
      interactionId: "ix-2",
      authorityConfig: { authorityTransport: "discord", discordEnabled: true },
      decision: { decisionId: "ai_2", fingerprint: {} },
      consumeDecision: async () => {
        discordConsumed += 1;
        return { mutated: true, result: "consumed" };
      },
    });
    expect(authDiscord.mutated).toBe(true);
    expect(discordConsumed).toBe(1);
  });

  it("rejects stale fingerprint and duplicate Discord interactions idempotently", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleDiscordInteraction } = await import("../scripts/human-decision-transport/index.mjs");
    const seen = new Set<string>();
    const first = await handleDiscordInteraction({
      callbackData: `ak:${"v".repeat(24)}`,
      interactionId: "dup-1",
      seenInteractionIds: seen,
      authorityConfig: { authorityTransport: "discord" },
      decision: { decisionId: "ai_x", fingerprint: { expectedHeadSha: "aaa" } },
      currentFingerprint: { expectedHeadSha: "bbb" },
      consumeDecision: async () => ({ mutated: true }),
    });
    expect(first.reasonCode).toBe("stale-head");

    const ok = await handleDiscordInteraction({
      callbackData: `ak:${"w".repeat(24)}`,
      interactionId: "dup-2",
      seenInteractionIds: seen,
      authorityConfig: { authorityTransport: "discord" },
      decision: { decisionId: "ai_y", fingerprint: { analysisId: "same" } },
      currentFingerprint: { analysisId: "same" },
      consumeDecision: async () => ({ mutated: true, result: "consumed" }),
    });
    expect(ok.mutated).toBe(true);
    const replay = await handleDiscordInteraction({
      callbackData: `ak:${"w".repeat(24)}`,
      interactionId: "dup-2",
      seenInteractionIds: seen,
      authorityConfig: { authorityTransport: "discord" },
      decision: { decisionId: "ai_y", fingerprint: {} },
      consumeDecision: async () => ({ mutated: true }),
    });
    expect(replay.reasonCode).toBe("duplicate-interaction");
    expect(replay.mutated).toBe(false);
  });

  it("previews shadow Discord delivery without live send and without consuming authority", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const mod = await import("../scripts/human-decision-transport/index.mjs");
    const { createDecisionEnvelope, previewDiscordDecision, sendDiscordDecision } = mod;
    const registry = {
      repositories: [
        {
          repoKey: "bookshelf",
          identity: "kyamada1928/BookShelf",
          state: "ACTIVE",
          discordChannelId: "111111111111111111",
        },
      ],
    };
    const envelope = createDecisionEnvelope({
      decisionId: "DEC-SHADOW-1",
      decisionType: "product-decision",
      repoKey: "bookshelf",
      repository: "kyamada1928/BookShelf",
      actions: ["APPROVE", "REJECT", "DEFER"],
      title: "Shadow product",
    });
    const preview = previewDiscordDecision({
      envelope,
      tokens: { APPROVE: "a".repeat(16), REJECT: "b".repeat(16), DEFER: "c".repeat(16) },
      registry,
      authorityConfig: { authorityTransport: "telegram", discordEnabled: true },
    });
    expect(preview.ok).toBe(true);
    expect(preview.mode).toBe("shadow");
    expect(preview.card.message).toContain("SHADOW");
    expect(preview.authorityIdentity.decisionId).toBe("DEC-SHADOW-1");

    const dry = await sendDiscordDecision({
      envelope,
      tokens: { APPROVE: "a".repeat(16), REJECT: "b".repeat(16), DEFER: "c".repeat(16) },
      registry,
      authorityConfig: { authorityTransport: "telegram", discordEnabled: true },
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.delivered).toBe(false);
    expect(dry.delivery.sendStatus).toBe("dry-run");
  });

  it("allows deferred #55-like redelivery only after Discord is authority and fingerprint matches", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deferredRedeliveryForTransport } = await import("../scripts/human-decision-transport/index.mjs");
    const deferred = {
      state: "deferred",
      notificationEventType: "approval-needed",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 55,
      approvalContextDigest: "0aac13f6",
      interactionId: "ai_4e5c5bf8",
    };
    const evidence = {
      issue: { state: "OPEN", labels: ["agent:analyzed"] },
      readOnlyClaim: { approvalContextDigest: "0aac13f6", state: "analyzed" },
      writeClaimExists: false,
    };
    expect(
      deferredRedeliveryForTransport(deferred, evidence, {
        authorityConfig: { authorityTransport: "telegram" },
        targetTransport: "discord",
      }).reasonCode,
    ).toBe("target-transport-not-authoritative");

    expect(
      deferredRedeliveryForTransport(deferred, evidence, {
        authorityConfig: { authorityTransport: "discord" },
        targetTransport: "discord",
      }),
    ).toMatchObject({ eligible: true, reasonCode: "same-subject-same-analysis" });

    expect(
      deferredRedeliveryForTransport(
        deferred,
        { ...evidence, readOnlyClaim: { approvalContextDigest: "DIFFERENT" } },
        { authorityConfig: { authorityTransport: "discord" }, targetTransport: "discord" },
      ).reasonCode,
    ).toBe("analysis-fingerprint-drift");
  });

  it("does not look up or consume the ledger while Discord is not the authority", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleDiscordInteraction } = await import("../scripts/human-decision-transport/index.mjs");
    let lookups = 0;
    let consumes = 0;
    const result = await handleDiscordInteraction({
      callbackData: `ak:${"z".repeat(24)}`,
      interactionId: "ix-shadow",
      authorityConfig: { authorityTransport: "telegram", discordEnabled: true },
      lookupDecision: async () => {
        lookups += 1;
        return { decisionId: "ai_real", fingerprint: {} };
      },
      consumeDecision: async () => {
        consumes += 1;
        return { mutated: true };
      },
    });
    expect(result).toMatchObject({ result: "not-authoritative", mutated: false, decisionId: null });
    expect(lookups).toBe(0);
    expect(consumes).toBe(0);
  });

  it("persists Discord routing through serialize and fails closed on invalid Fleet channel assignments", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const registryModule = await import("../scripts/fleet-registry/registry.mjs");
    const { createEmptyRegistry, serializeRegistry, setRepositoryDiscordChannel } = registryModule;
    const entry = (repoKey: string, state: string) => ({
      repoKey,
      owner: "o",
      repo: repoKey,
      identity: `o/${repoKey}`,
      local: { path: `/tmp/${repoKey}`, realPath: `/tmp/${repoKey}` },
      defaultBranch: "main",
      state,
      discoveredAt: "2026-01-01T00:00:00.000Z",
      activatedAt: null,
      lastHealthCheckAt: null,
      reasonCode: null,
    });
    const registry = createEmptyRegistry();
    registry.repositories.push(entry("alpha", "ACTIVE"), entry("beta", "ACTIVE"), entry("gamma", "BLOCKED"));
    const withoutRouting = serializeRegistry(registry);
    expect(withoutRouting).not.toContain("discordChannelId");

    const next = setRepositoryDiscordChannel(registry, "alpha", "123456789012345678");
    const parsed = JSON.parse(serializeRegistry(next));
    expect(parsed.repositories.find((r: { repoKey: string }) => r.repoKey === "alpha").discordChannelId).toBe("123456789012345678");
    expect(parsed.repositories.find((r: { repoKey: string }) => r.repoKey === "beta").discordChannelId).toBeUndefined();
    expect(registry.repositories[0].discordChannelId).toBeUndefined();

    expect(() => setRepositoryDiscordChannel(next, "beta", "123456789012345678")).toThrow(/Duplicate Discord channel/);
    expect(() => setRepositoryDiscordChannel(next, "gamma", "100000000000000001")).toThrow(/ACTIVE/);
    expect(() => setRepositoryDiscordChannel(next, "missing", "100000000000000002")).toThrow(/not found/);
    expect(() => setRepositoryDiscordChannel(next, "beta", "not-a-snowflake")).toThrow(/numeric/);
  });

  it("sets Discord routing through the Fleet CLI with dry-run support", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fleet-discord-"));
    const registryPath = path.join(dir, "fleet-registry.json");
    const repo = {
      repoKey: "alpha",
      owner: "o",
      repo: "alpha",
      identity: "o/alpha",
      local: { path: "/tmp/alpha", realPath: "/tmp/alpha" },
      defaultBranch: "main",
      state: "ACTIVE",
      discoveredAt: "2026-01-01T00:00:00.000Z",
      activatedAt: null,
      lastHealthCheckAt: null,
      reasonCode: null,
    };
    await fs.writeFile(registryPath, `${JSON.stringify({ schemaVersion: 1, repositories: [repo] }, null, 2)}\n`);
    const before = await fs.readFile(registryPath, "utf8");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { main } = await import("../scripts/fleet-registry.mjs");
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await main(["set-discord-channel", "alpha", "123456789012345678", "--dry-run"], { registryPath });
      expect(await fs.readFile(registryPath, "utf8")).toBe(before);
      await main(["set-discord-channel", "alpha", "123456789012345678"], { registryPath });
    } finally {
      process.stdout.write = write;
    }
    const after = JSON.parse(await fs.readFile(registryPath, "utf8"));
    expect(after.repositories[0]).toMatchObject({ ...repo, discordChannelId: "123456789012345678" });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("rejects unknown fleet discordChannelId fields that are non-numeric and accepts valid optional mapping", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createEmptyRegistry, validateRegistry } = await import("../scripts/fleet-registry/registry.mjs");
    const registry = createEmptyRegistry();
    registry.repositories.push({
      repoKey: "bookshelf",
      owner: "kyamada1928",
      repo: "BookShelf",
      identity: "kyamada1928/BookShelf",
      local: { path: "/tmp/BookShelf", realPath: "/tmp/BookShelf" },
      defaultBranch: "main",
      state: "ACTIVE",
      discoveredAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      lastHealthCheckAt: null,
      reasonCode: null,
      discordChannelId: "123456789012345678",
    });
    expect(() => validateRegistry(registry)).not.toThrow();
    registry.repositories[0].discordChannelId = "not-a-snowflake";
    expect(() => validateRegistry(registry)).toThrow(/discordChannelId/);
  });
});
