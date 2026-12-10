import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

async function tempRuntime(): Promise<{ base: string; stateRoot: string; configPath: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-m14-hook-"));
  tempDirs.push(base);
  const stateRoot = path.join(base, "state");
  await fs.mkdir(stateRoot);
  const configPath = path.join(base, "runtime.json");
  await fs.writeFile(
    configPath,
    `${JSON.stringify({ schemaVersion: 1, repoKey: "bookshelf", stateRoot }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return { base, stateRoot, configPath };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function openclawConfig() {
  return { channels: { telegram: { allowFrom: ["telegram:12345"] } } };
}

describe("M-14 OpenClaw Telegram inbound adapter", () => {
  it("extracts text Telegram replies with replyToId and allowed sender only", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { safeTelegramInboundFromOpenClaw, isAllowedTelegramSender } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const inbound = safeTelegramInboundFromOpenClaw(
      { from: "12345", content: "M14-OK", metadata: { messageId: "in-1", replyToId: "out-1" } },
      { channelId: "telegram", conversationId: "redacted" },
    );
    expect(inbound).toMatchObject({ messageId: "in-1", replyToMessageId: "out-1", text: "M14-OK", senderId: "12345" });
    expect(isAllowedTelegramSender({ senderId: "12345", config: openclawConfig() })).toBe(true);
    expect(isAllowedTelegramSender({ senderId: "67890", config: openclawConfig() })).toBe(false);
  });

  it("extracts OpenClaw Telegram reply context and strips it from human text", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { safeTelegramInboundFromOpenClaw } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const inbound = safeTelegramInboundFromOpenClaw(
      {
        from: "12345",
        content: "M14-OK\n\n[Replying to Agent Kit id:out-1]\nM-14 response test\n[/Replying]",
        metadata: { messageId: "in-1" },
      },
      { channelId: "telegram" },
    );
    expect(inbound).toMatchObject({ messageId: "in-1", replyToMessageId: "out-1", text: "M14-OK", senderId: "12345" });
  });

  it("accepts normalized OpenClaw reply context fields without raw metadata routing", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { safeTelegramInboundFromOpenClaw } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const inbound = safeTelegramInboundFromOpenClaw(
      { from: "12345", content: "M14-OK", metadata: { messageId: "in-1", replyContext: { id: "out-1" } } },
      { channelId: "telegram" },
    );
    expect(inbound).toMatchObject({ messageId: "in-1", replyToMessageId: "out-1", text: "M14-OK", senderId: "12345" });
  });

  it("ignores non-Telegram, no replyToId, attachment, empty, oversized, and control-character input", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { safeTelegramInboundFromOpenClaw } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    expect(safeTelegramInboundFromOpenClaw({ from: "12345", content: "M14-OK", metadata: { replyToId: "out-1" } }, { channelId: "slack" })).toBeNull();
    expect(safeTelegramInboundFromOpenClaw({ from: "12345", content: "M14-OK", metadata: {} }, { channelId: "telegram" })).toBeNull();
    expect(safeTelegramInboundFromOpenClaw({ from: "12345", content: "M14-OK", metadata: { replyToId: "out-1", photo: {} } }, { channelId: "telegram" })).toBeNull();
    expect(safeTelegramInboundFromOpenClaw({ from: "12345", content: "", metadata: { replyToId: "out-1" } }, { channelId: "telegram" })).toBeNull();
    expect(safeTelegramInboundFromOpenClaw({ from: "12345", content: "x".repeat(4001), metadata: { replyToId: "out-1" } }, { channelId: "telegram" })).toBeNull();
    expect(safeTelegramInboundFromOpenClaw({ from: "12345", content: "bad\u0000", metadata: { replyToId: "out-1" } }, { channelId: "telegram" })).toBeNull();
  });

  it("passes only safe fields to writeback and does not leak raw metadata in result", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramMessageReceived } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const runtime = await tempRuntime();
    const calls: unknown[] = [];
    const result = await handleOpenClawTelegramMessageReceived({
      event: {
        from: "12345",
        content: "承認",
        metadata: { messageId: "in-1", replyToId: "out-1", token: "SECRET", chatId: "CHAT-ID" },
      },
      ctx: { channelId: "telegram", conversationId: "conversation" },
      openclawConfig: openclawConfig(),
      runtimeConfigPath: runtime.configPath,
      writeback: async (args: unknown) => {
        calls.push(args);
        return { result: "written", reasonCode: null };
      },
    });
    expect(result).toMatchObject({ handled: true });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).toContain("out-1");
    expect(JSON.stringify(calls[0])).toContain("承認");
    expect(JSON.stringify(calls[0])).not.toMatch(/SECRET|CHAT-ID|conversation|12345/);
    expect(JSON.stringify(result)).not.toMatch(/SECRET|CHAT-ID|承認|12345/);
    const diagnostics = JSON.parse(
      await fs.readFile(path.join(runtime.stateRoot, "notifications", "responses", "_diagnostics", "telegram-inbound.json"), "utf8"),
    );
    expect(diagnostics.counters).toMatchObject({
      gatewayMessageObserved: 1,
      telegramMessageObserved: 1,
      replyObserved: 1,
      senderAccepted: 1,
      bridgeInvoked: 1,
      writebackSucceeded: 1,
    });
    expect(JSON.stringify(diagnostics)).not.toMatch(/SECRET|CHAT-ID|承認|12345|out-1|in-1/);
  });

  it("rejects unknown pending interaction and disallowed sender before writeback", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramMessageReceived } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const runtime = await tempRuntime();
    const disallowed = await handleOpenClawTelegramMessageReceived({
      event: { from: "67890", content: "M14-OK", metadata: { messageId: "in-1", replyToId: "out-1" } },
      ctx: { channelId: "telegram" },
      openclawConfig: openclawConfig(),
      runtimeConfigPath: runtime.configPath,
      writeback: async () => {
        throw new Error("must not call writeback");
      },
    });
    const unknown = await handleOpenClawTelegramMessageReceived({
      event: { from: "12345", content: "M14-OK", metadata: { messageId: "in-1", replyToId: "missing" } },
      ctx: { channelId: "telegram" },
      openclawConfig: openclawConfig(),
      runtimeConfigPath: runtime.configPath,
    });
    expect(disallowed).toMatchObject({ handled: false, reasonCode: "sender-not-allowed" });
    expect(unknown).toMatchObject({ handled: false, reasonCode: "unknown-interaction" });
  });

  it("records safe inbound ignore reasons without storing identifiers or text", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramMessageReceived } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const runtime = await tempRuntime();
    const result = await handleOpenClawTelegramMessageReceived({
      event: { from: "12345", content: "M14-OK", metadata: { messageId: "in-1" } },
      ctx: { channelId: "telegram" },
      openclawConfig: openclawConfig(),
      runtimeConfigPath: runtime.configPath,
    });
    expect(result).toMatchObject({ handled: false, reasonCode: "reply-missing" });
    const diagnostics = JSON.parse(
      await fs.readFile(path.join(runtime.stateRoot, "notifications", "responses", "_diagnostics", "telegram-inbound.json"), "utf8"),
    );
    expect(diagnostics.counters).toMatchObject({ gatewayMessageObserved: 1, telegramMessageObserved: 1, inboundIgnored: 1 });
    expect(diagnostics.lastReasonCode).toBe("reply-missing");
    expect(JSON.stringify(diagnostics)).not.toMatch(/M14-OK|12345|in-1/);
  });

  it("plugin registers OpenClaw 2026.7 hooks with named preprocessed fallback and config path fallback", async () => {
    const runtime = await tempRuntime();
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown> = {};
    const internalHooks: Record<string, { handler: (event: unknown) => Promise<void> | void; opts?: { name?: string } }> = {};
    const api = {
      pluginConfig: {},
      config: {
        ...openclawConfig(),
        plugins: { entries: { "agent-kit-telegram-response": { config: { runtimeConfigPath: runtime.configPath } } } },
      },
      logger: { info: () => {}, warn: () => {} },
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        hooks[name] = handler;
      },
      registerHook: (
        name: string,
        handler: (event: unknown) => Promise<void> | void,
        opts?: { name?: string },
      ) => {
        internalHooks[name] = opts === undefined ? { handler } : { handler, opts };
      },
    };
    // @ts-expect-error Runtime OpenClaw plugin is plain JS.
    const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
    plugin.default(api);
    expect(typeof hooks.message_received).toBe("function");
    expect(typeof hooks.before_dispatch).toBe("function");
    expect(typeof internalHooks["message:preprocessed"]?.handler).toBe("function");
    expect(internalHooks["message:preprocessed"]?.opts?.name).toBe("agent-kit-telegram-response-preprocessed");

    const handler = hooks.message_received;
    if (!handler) throw new Error("message_received hook was not registered");
    await handler(
      { from: "12345", content: "M14-OK", replyToId: "missing", metadata: { messageId: "in-1" } },
      { channelId: "telegram" },
    );
    const diagnostics = JSON.parse(
      await fs.readFile(path.join(runtime.stateRoot, "notifications", "responses", "_diagnostics", "telegram-inbound.json"), "utf8"),
    );
    expect(diagnostics.counters).toMatchObject({ gatewayMessageObserved: 1, telegramMessageObserved: 1, bridgeRejected: 1 });
  });

  it("before_dispatch short-circuits only after successful M-14 handling", async () => {
    const runtime = await tempRuntime();
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown> = {};
    const api = {
      pluginConfig: { runtimeConfigPath: runtime.configPath },
      config: openclawConfig(),
      logger: { info: () => {}, warn: () => {} },
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        hooks[name] = handler;
      },
      registerHook: () => {},
    };
    // @ts-expect-error Runtime OpenClaw plugin is plain JS.
    const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
    plugin.default(api);
    const beforeDispatch = hooks.before_dispatch;
    if (!beforeDispatch) throw new Error("before_dispatch hook was not registered");

    expect(
      await beforeDispatch({ channel: "telegram", senderId: "12345", body: "hello" }, { channelId: "telegram" }),
    ).toBeUndefined();
    expect(
      await beforeDispatch(
        { channel: "telegram", senderId: "12345", body: "M14-OK", replyToId: "no-such" },
        { channelId: "telegram" },
      ),
    ).toBeUndefined();
    expect(
      await beforeDispatch(
        { channel: "telegram", senderId: "99999", body: "M14-OK", replyToId: "out-1" },
        { channelId: "telegram" },
      ),
    ).toBeUndefined();

    vi.resetModules();
    vi.doMock("../scripts/telegram-response/openclaw-inbound.mjs", async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        handleOpenClawTelegramMessageReceived: async () => ({ handled: true, reasonCode: "written" }),
      };
    });
    const hooks2: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown> = {};
    // @ts-expect-error Runtime OpenClaw plugin is plain JS.
    const plugin2 = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
    plugin2.default({
      pluginConfig: { runtimeConfigPath: runtime.configPath },
      config: openclawConfig(),
      logger: { info: () => {}, warn: () => {} },
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        hooks2[name] = handler;
      },
      registerHook: () => {},
    });
    const claim = await hooks2.before_dispatch?.(
      { channel: "telegram", senderId: "12345", body: "M14-OK", replyToId: "out-1" },
      { channelId: "telegram" },
    );
    expect(claim).toEqual({ handled: true });
    vi.doUnmock("../scripts/telegram-response/openclaw-inbound.mjs");
    vi.resetModules();
  });

  it("forwards allowed M8 callback data to idea-foundry ingress", async () => {
    const runtime = await tempRuntime();
    const repoRoot = path.join(runtime.base, "idea-foundry");
    const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
    const pendingContext = path.join(repoRoot, "docs", "pending.json");
    const decisionLog = path.join(repoRoot, "docs", "m8-log.json");
    const output = path.join(repoRoot, "docs", "callback.json");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.mkdir(path.dirname(pendingContext), { recursive: true });
    await fs.writeFile(script, "#!/usr/bin/env python3\n");
    await fs.writeFile(pendingContext, "{}\n");
    const calls: unknown[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawnSync: (...args: unknown[]) => {
        calls.push(args);
        return { status: 0, stdout: '{"append_status":"appended"}\n', stderr: "" };
      },
    }));
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback } = await import("../scripts/telegram-response/openclaw-inbound.mjs");

    const result = await handleOpenClawTelegramCallback({
      event: {
        callbackData: "m8:v1:approve:DEC-PV1-003-PRODUCT-001",
        senderId: "12345",
        metadata: { messageId: "518" },
        timestamp: "2026-08-24T13:37:25Z",
      },
      ctx: { channelId: "telegram", senderId: "12345" },
      openclawConfig: {
        ...openclawConfig(),
        integrations: { ideaFoundryM8: { repoRoot, script, pendingContext, decisionLog, output, stateDir: path.join(repoRoot, "docs") } },
      },
      runtimeConfigPath: runtime.configPath,
    });

    expect(result).toMatchObject({ handled: true, reasonCode: "m8-decision-written" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("python3");
    expect(calls[0]?.[1]).toEqual([
      script,
      "--callback-data",
      "m8:v1:approve:DEC-PV1-003-PRODUCT-001",
      "--pending-context",
      pendingContext,
      "--decision-log",
      decisionLog,
      "--output",
      output,
      "--state-dir",
      path.join(repoRoot, "docs"),
      "--telegram-message-id",
      "518",
      "--telegram-sender-id",
      "12345",
      "--observed-at",
      "2026-08-24T13:37:25Z",
    ]);
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("claims conversational callback_data M8 payloads before normal dispatch", async () => {
    const runtime = await tempRuntime();
    const repoRoot = path.join(runtime.base, "idea-foundry");
    const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
    const stateDir = path.join(runtime.base, "state", "idea-foundry", "production-v1");
    const pendingContext = path.join(stateDir, "production-v1-current-pending-decision-context.json");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(script, "#!/usr/bin/env python3\n");
    await fs.writeFile(pendingContext, "{}\n");
    const calls: unknown[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawnSync: (...args: unknown[]) => {
        calls.push(args);
        return { status: 0, stdout: '{"append_status":"appended"}\n', stderr: "" };
      },
    }));
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback } = await import("../scripts/telegram-response/openclaw-inbound.mjs");

    const result = await handleOpenClawTelegramCallback({
      event: {
        content: "callback_data: m8:v1:approve:DEC-PV1-004-PRODUCT-001",
        senderId: "12345",
        metadata: { message_id: "528", observedAt: "2026-08-25T13:41:05Z" },
      },
      ctx: { channelId: "telegram", senderId: "12345" },
      openclawConfig: {
        ...openclawConfig(),
        integrations: { ideaFoundryM8: { repoRoot, script, stateDir } },
      },
      runtimeConfigPath: runtime.configPath,
    });

    expect(result).toMatchObject({ handled: true, reasonCode: "m8-decision-written" });
    expect(calls[0]?.[1]).toEqual([
      script,
      "--callback-data",
      "m8:v1:approve:DEC-PV1-004-PRODUCT-001",
      "--pending-context",
      pendingContext,
      "--decision-log",
      path.join(stateDir, "m8-telegram-product-decisions-log.json"),
      "--output",
      path.join(stateDir, "production-v1-product-decision-callback.json"),
      "--state-dir",
      stateDir,
      "--telegram-message-id",
      "528",
      "--telegram-sender-id",
      "12345",
      "--observed-at",
      "2026-08-25T13:41:05Z",
    ]);
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("plugin claims live Run #005 conversational callback wrapper before normal dispatch", async () => {
    const runtime = await tempRuntime();
    const repoRoot = path.join(runtime.base, "idea-foundry");
    const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
    const pendingContext = path.join(repoRoot, "docs", "production-v1-current-pending-decision-context.json");
    const decisionLog = path.join(repoRoot, "docs", "m8-telegram-product-decisions-log.json");
    const output = path.join(repoRoot, "docs", "production-v1-product-decision-callback.json");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.mkdir(path.dirname(pendingContext), { recursive: true });
    await fs.writeFile(script, "#!/usr/bin/env python3\n");
    await fs.writeFile(pendingContext, "{}\n");
    const calls: unknown[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawnSync: (...args: unknown[]) => {
        calls.push(args);
        return { status: 0, stdout: '{"append_status":"appended"}\n', stderr: "" };
      },
    }));
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown> = {};
    // @ts-expect-error Runtime OpenClaw plugin is plain JS.
    const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
    plugin.default({
      pluginConfig: { runtimeConfigPath: runtime.configPath },
      config: {
        channels: { telegram: { allowFrom: ["telegram:8000000001"] } },
        integrations: { ideaFoundryM8: { repoRoot, script, pendingContext, decisionLog, output, stateDir: path.join(repoRoot, "docs") } },
      },
      logger: { info: () => {}, warn: () => {} },
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        hooks[name] = handler;
      },
      registerHook: () => {},
    });

    const result = await hooks.before_dispatch?.(
      {
        channel: "telegram",
        message: {
          role: "user",
          sourceChannel: "telegram",
          senderId: "8000000001",
          content: "callback_data: m8:v1:approve:DEC-PV1-005-PRODUCT-001",
        },
      },
      { channelId: "telegram" },
    );

    expect(result).toEqual({ handled: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual([
      script,
      "--callback-data",
      "m8:v1:approve:DEC-PV1-005-PRODUCT-001",
      "--pending-context",
      pendingContext,
      "--decision-log",
      decisionLog,
      "--output",
      output,
      "--state-dir",
      path.join(repoRoot, "docs"),
      "--telegram-sender-id",
      "8000000001",
    ]);
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("plugin claims live OpenClaw before_dispatch flat callback_data content before normal dispatch", async () => {
    const runtime = await tempRuntime();
    const repoRoot = path.join(runtime.base, "idea-foundry");
    const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
    const pendingContext = path.join(repoRoot, "docs", "production-v1-current-pending-decision-context.json");
    const decisionLog = path.join(repoRoot, "docs", "m8-telegram-product-decisions-log.json");
    const output = path.join(repoRoot, "docs", "production-v1-product-decision-callback.json");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.mkdir(path.dirname(pendingContext), { recursive: true });
    await fs.writeFile(script, "#!/usr/bin/env python3\n");
    await fs.writeFile(pendingContext, "{}\n");
    const calls: unknown[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawnSync: (...args: unknown[]) => {
        calls.push(args);
        return { status: 0, stdout: '{"append_status":"appended"}\n', stderr: "" };
      },
    }));
    const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown> = {};
    // @ts-expect-error Runtime OpenClaw plugin is plain JS.
    const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
    plugin.default({
      pluginConfig: { runtimeConfigPath: runtime.configPath },
      config: {
        channels: { telegram: { allowFrom: ["telegram:8000000001"] } },
        integrations: { ideaFoundryM8: { repoRoot, script, pendingContext, decisionLog, output, stateDir: path.join(repoRoot, "docs") } },
      },
      logger: { info: () => {}, warn: () => {} },
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        hooks[name] = handler;
      },
      registerHook: () => {},
    });

    const result = await hooks.before_dispatch?.(
      {
        channel: "telegram",
        content: "callback_data: m8:v1:approve:DEC-PV1-006-PRODUCT-001",
        body: "callback_data: m8:v1:approve:DEC-PV1-006-PRODUCT-001",
        senderId: "8000000001",
      },
      { channelId: "telegram", senderId: "8000000001" },
    );

    expect(result).toEqual({ handled: true });
    expect(typeof hooks.inbound_claim).toBe("function");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual([
      script,
      "--callback-data",
      "m8:v1:approve:DEC-PV1-006-PRODUCT-001",
      "--pending-context",
      pendingContext,
      "--decision-log",
      decisionLog,
      "--output",
      output,
      "--state-dir",
      path.join(repoRoot, "docs"),
      "--telegram-sender-id",
      "8000000001",
    ]);

    const replay = await hooks.inbound_claim?.(
      {
        channel: "telegram",
        content: "callback_data: m8:v1:approve:DEC-PV1-006-PRODUCT-001",
        body: "callback_data: m8:v1:approve:DEC-PV1-006-PRODUCT-001",
        senderId: "8000000001",
      },
      { channelId: "telegram", senderId: "8000000001" },
    );
    expect(replay).toEqual({ handled: true });
    expect(calls).toHaveLength(2);
    expect((calls[1]?.[1] as string[])?.[2]).toBe("m8:v1:approve:DEC-PV1-006-PRODUCT-001");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("registers telegram interactive handlers for ak and m8 namespaces", async () => {
    const runtime = await tempRuntime();
    const repoRoot = path.join(runtime.base, "idea-foundry");
    const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
    const pendingContext = path.join(repoRoot, "docs", "production-v1-current-pending-decision-context.json");
    const decisionLog = path.join(repoRoot, "docs", "m8-telegram-product-decisions-log.json");
    const output = path.join(repoRoot, "docs", "production-v1-product-decision-callback.json");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.mkdir(path.dirname(pendingContext), { recursive: true });
    await fs.writeFile(script, "#!/usr/bin/env python3\n");
    await fs.writeFile(pendingContext, "{}\n");
    const calls: unknown[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawnSync: (...args: unknown[]) => {
        calls.push(args);
        return { status: 0, stdout: '{"append_status":"replayed"}\n', stderr: "" };
      },
    }));
    const interactive: Array<{ channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }> = [];
    // @ts-expect-error Runtime OpenClaw plugin is plain JS.
    const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
    plugin.default({
      pluginConfig: { runtimeConfigPath: runtime.configPath },
      config: {
        channels: { telegram: { allowFrom: ["telegram:8000000001"] } },
        integrations: { ideaFoundryM8: { repoRoot, script, pendingContext, decisionLog, output, stateDir: path.join(repoRoot, "docs") } },
      },
      logger: { info: () => {}, warn: () => {} },
      on: () => {},
      registerHook: () => {},
      registerInteractiveHandler: (registration: { channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }) => {
        interactive.push(registration);
      },
    });

    expect(interactive.filter((item) => item.channel === "telegram").map((item) => item.namespace).sort()).toEqual(["ak", "m8", "pv1"]);
    const m8 = interactive.find((item) => item.channel === "telegram" && item.namespace === "m8");
    if (!m8) throw new Error("m8 interactive handler was not registered");
    const result = await m8.handler({
      senderId: "8000000001",
      callback: {
        data: "m8:v1:approve:DEC-PV1-006-PRODUCT-001",
        namespace: "m8",
        payload: "v1:approve:DEC-PV1-006-PRODUCT-001",
        messageId: "572",
      },
    });
    expect(result).toEqual({ handled: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual([
      script,
      "--callback-data",
      "m8:v1:approve:DEC-PV1-006-PRODUCT-001",
      "--pending-context",
      pendingContext,
      "--decision-log",
      decisionLog,
      "--output",
      output,
      "--state-dir",
      path.join(repoRoot, "docs"),
      "--telegram-message-id",
      "572",
      "--telegram-sender-id",
      "8000000001",
    ]);
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("plugin handles named message:preprocessed Telegram reply context", async () => {
    const runtime = await tempRuntime();
    const internalHooks: Record<string, { handler: (event: unknown) => Promise<void> | void; opts?: { name?: string } }> = {};
    const api = {
      pluginConfig: {},
      config: {
        ...openclawConfig(),
        plugins: { entries: { "agent-kit-telegram-response": { config: { runtimeConfigPath: runtime.configPath } } } },
      },
      logger: { info: () => {}, warn: () => {} },
      on: () => {},
      registerHook: (
        name: string,
        handler: (event: unknown) => Promise<void> | void,
        opts?: { name?: string },
      ) => {
        internalHooks[name] = opts === undefined ? { handler } : { handler, opts };
      },
    };
    // @ts-expect-error Runtime OpenClaw plugin is plain JS.
    const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
    plugin.default(api);
    expect(internalHooks["message:preprocessed"]?.opts?.name).toBe("agent-kit-telegram-response-preprocessed");
    const handler = internalHooks["message:preprocessed"]?.handler;
    expect(typeof handler).toBe("function");
    if (!handler) throw new Error("message:preprocessed hook was not registered");
    await handler({
      context: {
        senderId: "12345",
        channelId: "telegram",
        messageId: "in-1",
        body: "M14-OK\n\n[Replying to Agent Kit id:missing]\nM-14 response test\n[/Replying]",
      },
    });
    const diagnostics = JSON.parse(
      await fs.readFile(path.join(runtime.stateRoot, "notifications", "responses", "_diagnostics", "telegram-inbound.json"), "utf8"),
    );
    expect(diagnostics.counters).toMatchObject({ gatewayMessageObserved: 1, telegramMessageObserved: 1, replyObserved: 1, bridgeRejected: 1 });
    expect(JSON.stringify(diagnostics)).not.toMatch(/M14-OK|12345|in-1|missing/);
  });

  it("manifest declares hook activation required for OpenClaw 2026.7 startup", async () => {
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(process.cwd(), "integrations/openclaw/plugins/agent-kit-telegram-response/openclaw.plugin.json"),
        "utf8",
      ),
    );
    expect(manifest.activation?.onCapabilities).toContain("hook");
  });

  it("forwards allowed pv1 issue-ready callback data to idea-foundry ingress and not write/merge actions", async () => {
    const runtime = await tempRuntime();
    const repoRoot = path.join(runtime.base, "idea-foundry");
    const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
    const pendingContext = path.join(repoRoot, "docs", "pending.json");
    const issueReadyPending = path.join(repoRoot, "docs", "production-v1-current-pending-issue-ready-context.json");
    const issueReadyLog = path.join(repoRoot, "docs", "production-v1-issue-ready-decisions-log.json");
    const issueReadyOutput = path.join(repoRoot, "docs", "production-v1-issue-ready-callback.json");
    const decisionLog = path.join(repoRoot, "docs", "m8-log.json");
    const output = path.join(repoRoot, "docs", "callback.json");
    const stateDir = path.join(repoRoot, "docs");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.mkdir(path.dirname(issueReadyPending), { recursive: true });
    await fs.writeFile(script, "#!/usr/bin/env python3\n");
    await fs.writeFile(pendingContext, "{}\n");
    await fs.writeFile(issueReadyPending, "{}\n");
    const calls: unknown[][] = [];
    const actionCalls: unknown[] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawnSync: (...args: unknown[]) => {
        calls.push(args);
        return { status: 0, stdout: '{"append_status":"appended"}\n', stderr: "" };
      },
    }));
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback } = await import("../scripts/telegram-response/openclaw-inbound.mjs");

    const result = await handleOpenClawTelegramCallback({
      event: {
        callbackData: "pv1:issue:ready:production-v1-20260824-009",
        senderId: "12345",
        metadata: { messageId: "610" },
        timestamp: "2026-09-05T00:00:00Z",
      },
      ctx: { channelId: "telegram", senderId: "12345" },
      openclawConfig: {
        ...openclawConfig(),
        integrations: {
          ideaFoundryM8: {
            repoRoot,
            script,
            pendingContext,
            decisionLog,
            output,
            issueReadyPending,
            issueReadyLog,
            issueReadyOutput,
            stateDir,
          },
        },
      },
      runtimeConfigPath: runtime.configPath,
      actionHandler: async (args: unknown) => {
        actionCalls.push(args);
        return { result: "approved" };
      },
    });

    expect(result).toMatchObject({ handled: true, reasonCode: "pv1-issue-decision-written" });
    expect(actionCalls).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual([
      script,
      "--callback-data",
      "pv1:issue:ready:production-v1-20260824-009",
      "--pending-context",
      pendingContext,
      "--decision-log",
      decisionLog,
      "--output",
      issueReadyOutput,
      "--issue-ready-pending-context",
      issueReadyPending,
      "--issue-ready-log",
      issueReadyLog,
      "--issue-ready-output",
      issueReadyOutput,
      "--state-dir",
      stateDir,
      "--telegram-message-id",
      "610",
      "--telegram-sender-id",
      "12345",
      "--observed-at",
      "2026-09-05T00:00:00Z",
    ]);
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("does not route write/merge ak callbacks through idea-foundry ingress", async () => {
    const runtime = await tempRuntime();
    const calls: unknown[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawnSync: (...args: unknown[]) => {
        calls.push(args);
        return { status: 0, stdout: "", stderr: "" };
      },
    }));
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { handleOpenClawTelegramCallback } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    const result = await handleOpenClawTelegramCallback({
      event: { callbackData: "ak:opaqueWriteToken", senderId: "12345", metadata: { messageId: "1" } },
      ctx: { channelId: "telegram", senderId: "12345" },
      openclawConfig: openclawConfig(),
      runtimeConfigPath: runtime.configPath,
      actionHandler: async () => ({ result: "approved", reasonCode: "approved" }),
    });
    expect(result).toMatchObject({ handled: true, reasonCode: "approved" });
    expect(calls).toHaveLength(0);
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });
});

const LIVE_PV1_READY = "pv1:issue:ready:production-v1-20260824-009";
const LIVE_PV1_REJECT = "pv1:issue:reject:production-v1-20260824-009";
const LIVE_PV1_DUPLICATE = "pv1:issue:duplicate:production-v1-20260824-009";
const LIVE_SENDER = "8000000001";
const LIVE_MESSAGE_ID = 594;

/**
 * OpenClaw 2026.7 Telegram callback_query path (installed runtime):
 * grammy callback.data → dispatchTelegramPluginInteractiveHandler(namespace before ':')
 * → if unmatched, synthetic user text `callback_data: ${data}` → before_dispatch
 * → if still unclaimed, LLM user_message.
 */
async function simulateOpenClawTelegramCallbackQuery(params: {
  interactive: Array<{ channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }>;
  hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>;
  data: string;
  senderId: string;
  messageId: string | number;
}): Promise<{ claimed: boolean; llmUserMessage: boolean; path: string; result?: unknown; acks: string[] }> {
  const namespace = params.data.split(":")[0] ?? "";
  const payload = params.data.slice(namespace.length + 1);
  const handler = params.interactive.find((item) => item.channel === "telegram" && item.namespace === namespace);
  const acks: string[] = [];
  if (handler) {
    const result = await handler.handler({
      senderId: params.senderId,
      callback: {
        data: params.data,
        namespace,
        payload,
        messageId: params.messageId,
        chatId: params.senderId,
      },
      respond: {
        reply: async ({ text }: { text: string }) => {
          acks.push(text);
        },
        editMessage: async ({ text }: { text: string }) => {
          acks.push(text);
        },
        clearButtons: async () => {},
      },
    });
    const claimed = Boolean(result && typeof result === "object" && "handled" in result && result.handled === true);
    return { claimed, llmUserMessage: !claimed, path: "interactive", result, acks };
  }
  const synthetic = params.data.startsWith("/") ? params.data : `callback_data: ${params.data}`;
  const fallback = await params.hooks.before_dispatch?.(
    {
      channel: "telegram",
      content: synthetic,
      body: synthetic,
      senderId: params.senderId,
      messageId: "100000000000000003",
    },
    { channelId: "telegram", senderId: params.senderId },
  );
  if (fallback && typeof fallback === "object" && "handled" in fallback && fallback.handled === true) {
    return { claimed: true, llmUserMessage: false, path: "before_dispatch", result: fallback, acks };
  }
  return { claimed: false, llmUserMessage: true, path: "conversation_fallback", result: { content: synthetic }, acks };
}

async function loadPluginWithIngress(params: {
  runtimeConfigPath?: string | null;
  pendingExists?: boolean;
}): Promise<{
  interactive: Array<{ channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }>;
  hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>;
  calls: unknown[][];
  script: string;
  pendingContext: string;
  issueReadyPending: string;
  issueReadyLog: string;
  issueReadyOutput: string;
  decisionLog: string;
  output: string;
  stateDir: string;
  logs: string[];
  runtimeBase: string;
}> {
  const runtime = await tempRuntime();
  const repoRoot = path.join(runtime.base, "idea-foundry");
  const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
  const pendingContext = path.join(repoRoot, "docs", "production-v1-current-pending-decision-context.json");
  const issueReadyPending = path.join(repoRoot, "docs", "production-v1-current-pending-issue-ready-context.json");
  const issueReadyLog = path.join(repoRoot, "docs", "production-v1-issue-ready-decisions-log.json");
  const issueReadyOutput = path.join(repoRoot, "docs", "production-v1-issue-ready-callback.json");
  const decisionLog = path.join(repoRoot, "docs", "m8-telegram-product-decisions-log.json");
  const output = path.join(repoRoot, "docs", "production-v1-product-decision-callback.json");
  const stateDir = path.join(repoRoot, "docs");
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.mkdir(path.dirname(issueReadyPending), { recursive: true });
  await fs.writeFile(script, "#!/usr/bin/env python3\n");
  await fs.writeFile(pendingContext, "{}\n");
  if (params.pendingExists !== false) await fs.writeFile(issueReadyPending, "{}\n");
  const calls: unknown[][] = [];
  vi.resetModules();
  vi.doMock("node:child_process", () => ({
    spawnSync: (...args: unknown[]) => {
      calls.push(args);
      return { status: 0, stdout: '{"append_status":"appended"}\n', stderr: "" };
    },
  }));
  const interactive: Array<{ channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }> = [];
  const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown> = {};
  const logs: string[] = [];
  // @ts-expect-error Runtime OpenClaw plugin is plain JS.
  const plugin = await import("../integrations/openclaw/plugins/agent-kit-telegram-response/index.js");
  plugin.default({
    pluginConfig: params.runtimeConfigPath === null ? {} : { runtimeConfigPath: params.runtimeConfigPath ?? runtime.configPath },
    config: {
      channels: { telegram: { allowFrom: [`telegram:${LIVE_SENDER}`] } },
      integrations: {
        ideaFoundryM8: {
          repoRoot,
          script,
          pendingContext,
          decisionLog,
          output,
          issueReadyPending,
          issueReadyLog,
          issueReadyOutput,
          stateDir,
        },
      },
    },
    logger: { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) },
    on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
      hooks[name] = handler;
    },
    registerHook: () => {},
    registerInteractiveHandler: (registration: { channel: string; namespace: string; handler: (context: unknown) => Promise<unknown> }) => {
      interactive.push(registration);
    },
  });
  return {
    interactive,
    hooks,
    calls,
    script,
    pendingContext,
    issueReadyPending,
    issueReadyLog,
    issueReadyOutput,
    decisionLog,
    output,
    stateDir,
    logs,
    runtimeBase: runtime.base,
  };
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

type DiscordAck = { text: string; ephemeral?: boolean };

function discordInteractionContext(data: string, respond: Record<string, unknown>) {
  const namespace = data.split(":")[0] ?? "";
  return {
    channel: "discord",
    senderId: "1000000000000000004",
    conversationId: "channel:1000000000000000008",
    interactionId: `ix-${namespace}-${data.length}`,
    interaction: { data, namespace, payload: data.slice(namespace.length + 1), messageId: "900" },
    respond,
  };
}

const DISCORD_SHADOW_CALLBACKS = [
  `ak:shadowtest-product-${"p".repeat(12)}`,
  `ak:shadowtest-write-${"w".repeat(12)}`,
  `ak:shadowtest-merge-${"m".repeat(12)}`,
  LIVE_PV1_READY,
  "m8:v1:approve:DEC-SHADOW-001",
];

describe("OpenClaw 2026.7 live Telegram callback_query dispatch", () => {
  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("does not register callback_query because it is not an OpenClaw plugin hook", async () => {
    const loaded = await loadPluginWithIngress({});
    expect(loaded.hooks.callback_query).toBeUndefined();
    expect(typeof loaded.hooks.before_dispatch).toBe("function");
    expect(loaded.interactive.filter((item) => item.channel === "telegram").map((item) => item.namespace).sort()).toEqual(["ak", "m8", "pv1"]);
    expect(loaded.interactive.filter((item) => item.channel === "discord").map((item) => item.namespace).sort()).toEqual(["ak", "m8", "pv1"]);
  });

  it("acks already-acknowledged Discord Product/Write/Merge/m8/pv1 interactions via ephemeral followUp without reaching the Telegram authority path", async () => {
    const loaded = await loadPluginWithIngress({});
    const before = await snapshotTree(loaded.runtimeBase);
    for (const data of DISCORD_SHADOW_CALLBACKS) {
      const namespace = data.split(":")[0] ?? "";
      const handler = loaded.interactive.find((item) => item.channel === "discord" && item.namespace === namespace);
      if (!handler) throw new Error(`discord ${namespace} handler missing`);
      const followUps: DiscordAck[] = [];
      const replies: DiscordAck[] = [];
      const result = await handler.handler(discordInteractionContext(data, {
        followUp: async (ack: DiscordAck) => { followUps.push(ack); },
        reply: async (ack: DiscordAck) => { replies.push(ack); },
      }));
      expect(result).toEqual({ handled: true });
      expect(followUps).toEqual([{ text: expect.stringMatching(/SHADOW \/ NOT_AUTHORITATIVE/), ephemeral: true }]);
      expect(replies).toEqual([]);
    }
    expect(loaded.logs.filter((line) => line.startsWith("agent-kit discord interaction kind="))).toEqual(
      DISCORD_SHADOW_CALLBACKS.map(() => "agent-kit discord interaction kind=component result=not-authoritative mutated=false reason=shadow-or-wrong-authority"),
    );
    expect(loaded.calls).toHaveLength(0);
    expect(await snapshotTree(loaded.runtimeBase)).toEqual(before);
  });

  it("keeps Discord interactions not-authoritative and unmutated when the ack followUp fails", async () => {
    const loaded = await loadPluginWithIngress({});
    const before = await snapshotTree(loaded.runtimeBase);
    for (const data of DISCORD_SHADOW_CALLBACKS) {
      const namespace = data.split(":")[0] ?? "";
      const handler = loaded.interactive.find((item) => item.channel === "discord" && item.namespace === namespace);
      if (!handler) throw new Error(`discord ${namespace} handler missing`);
      const replies: DiscordAck[] = [];
      const result = await handler.handler(discordInteractionContext(data, {
        followUp: async () => { throw new Error("Unknown interaction"); },
        reply: async (ack: DiscordAck) => { replies.push(ack); },
      }));
      expect(result).toEqual({ handled: true });
      expect(replies).toEqual([]);
    }
    expect(loaded.logs.filter((line) => line.startsWith("agent-kit discord interaction kind="))).toEqual(
      DISCORD_SHADOW_CALLBACKS.map(() => "agent-kit discord interaction kind=component result=not-authoritative mutated=false reason=shadow-or-wrong-authority"),
    );
    expect(loaded.logs.filter((line) => line === "agent-kit discord interaction ack not delivered")).toHaveLength(
      DISCORD_SHADOW_CALLBACKS.length,
    );
    expect(loaded.logs.some((line) => /result=(consumed|approved|accepted)|mutated=true/.test(line))).toBe(false);
    expect(loaded.calls).toHaveLength(0);
    expect(await snapshotTree(loaded.runtimeBase)).toEqual(before);
  });

  it("J15: a failed Discord ack cannot alter an authoritative consume result", async () => {
    const consume = vi.fn(async () => ({ handled: true, result: "approved", reasonCode: null, mutated: true, consumed: true, ack: "✅ Approved" }));
    vi.doMock("../scripts/human-decision-transport/openclaw-discord-inbound.mjs", () => ({ handleOpenClawDiscordInteractive: consume }));
    try {
      const loaded = await loadPluginWithIngress({});
      const handler = loaded.interactive.find((item) => item.channel === "discord" && item.namespace === "ak");
      if (!handler) throw new Error("discord ak handler missing");
      const replies: DiscordAck[] = [];
      const result = await handler.handler(discordInteractionContext(`ak:authoritative-${"a".repeat(12)}`, {
        followUp: async () => { throw new Error("Unknown interaction"); },
        reply: async (ack: DiscordAck) => { replies.push(ack); },
      }));
      expect(result).toEqual({ handled: true });
      expect(consume).toHaveBeenCalledTimes(1);
      expect(replies).toEqual([]);
      expect(loaded.logs).toContain("agent-kit discord interaction kind=component result=approved mutated=true");
      expect(loaded.logs).toContain("agent-kit discord interaction ack not delivered");
      expect(loaded.logs.indexOf("agent-kit discord interaction kind=component result=approved mutated=true")).toBeLessThan(
        loaded.logs.indexOf("agent-kit discord interaction ack not delivered"),
      );
    } finally {
      vi.doUnmock("../scripts/human-decision-transport/openclaw-discord-inbound.mjs");
    }
  });

  it("J4: Telegram ak/m8/pv1 callbacks under Discord authority answer NOT_AUTHORITATIVE without spawning ingress or touching state", async () => {
    const runtime = await tempRuntime();
    await fs.writeFile(
      runtime.configPath,
      `${JSON.stringify({
        schemaVersion: 1,
        repoKey: "bookshelf",
        stateRoot: runtime.stateRoot,
      })}\n`,
      { mode: 0o600 },
    );
    const authorityFile = path.join(runtime.stateRoot, "human-decision", "authority.json");
    await fs.mkdir(path.dirname(authorityFile), { recursive: true });
    await fs.writeFile(
      authorityFile,
      `${JSON.stringify({ schemaVersion: 1, authorityTransport: "discord", discord: { guildId: "1000000000000000005", allowedUserIds: ["1000000000000000004"] } })}\n`,
      { mode: 0o600 },
    );
    const loaded = await loadPluginWithIngress({ runtimeConfigPath: runtime.configPath });
    const before = await snapshotTree(runtime.base);
    for (const data of [`ak:telegramtoken-${"t".repeat(12)}`, "m8:v1:approve:DEC-PV1-006-PRODUCT-001", LIVE_PV1_READY]) {
      const namespace = data.split(":")[0] ?? "";
      const handler = loaded.interactive.find((item) => item.channel === "telegram" && item.namespace === namespace);
      if (!handler) throw new Error(`telegram ${namespace} handler missing`);
      const replies: Array<{ text: string }> = [];
      const edits: unknown[] = [];
      const result = await handler.handler({
        senderId: LIVE_SENDER,
        callback: { data, namespace, payload: data.slice(namespace.length + 1), messageId: "572" },
        respond: {
          reply: async (ack: { text: string }) => { replies.push(ack); },
          editMessage: async (edit: unknown) => { edits.push(edit); },
          clearButtons: async () => { edits.push("clear"); },
        },
      });
      expect(result).toEqual({ handled: true });
      expect(replies).toEqual([{ text: expect.stringMatching(/^NOT_AUTHORITATIVE/) }]);
      expect(edits).toEqual([]);
    }
    expect(loaded.calls).toHaveLength(0);
    expect(loaded.logs.filter((line) => line.startsWith("agent-kit telegram interaction result="))).toEqual(
      Array(3).fill("agent-kit telegram interaction result=not-authoritative mutated=false consume=false"),
    );
    expect(await snapshotTree(runtime.base)).toEqual(before);
  });

  it("logs a SHADOW ANSWER form submission by field name and length only, never its text", async () => {
    const loaded = await loadPluginWithIngress({});
    const before = await snapshotTree(loaded.runtimeBase);
    const handler = loaded.interactive.find((item) => item.channel === "discord" && item.namespace === "ak");
    if (!handler) throw new Error("discord ak handler missing");
    const followUps: DiscordAck[] = [];
    const context = discordInteractionContext(`ak:smoke${"a".repeat(24)}`, { followUp: async (ack: DiscordAck) => { followUps.push(ack); } });
    const result = await handler.handler({
      ...context,
      interaction: { ...context.interaction, kind: "modal", fields: [{ id: "f1", name: "answer", values: ["secret supplementary text"] }] },
    });
    expect(result).toEqual({ handled: true });
    expect(followUps).toEqual([{ text: expect.stringMatching(/SHADOW \/ NOT_AUTHORITATIVE/), ephemeral: true }]);
    expect(loaded.logs).toContain("agent-kit discord interaction kind=modal fields=answer:25 result=not-authoritative mutated=false reason=shadow-or-wrong-authority");
    expect(loaded.logs.join("\n")).not.toContain("secret supplementary text");
    expect(loaded.calls).toHaveLength(0);
    expect(await snapshotTree(loaded.runtimeBase)).toEqual(before);
  });

  it("never falls back to respond.reply (source-card edit) when followUp is unavailable", async () => {
    const loaded = await loadPluginWithIngress({});
    const handler = loaded.interactive.find((item) => item.channel === "discord" && item.namespace === "ak");
    if (!handler) throw new Error("discord ak handler missing");
    const replies: DiscordAck[] = [];
    const result = await handler.handler(discordInteractionContext(`ak:shadowtest-${"x".repeat(12)}`, {
      reply: async (ack: DiscordAck) => { replies.push(ack); },
    }));
    expect(result).toEqual({ handled: true });
    expect(replies).toEqual([]);
    expect(loaded.logs).toContain("agent-kit discord interaction kind=component result=not-authoritative mutated=false reason=shadow-or-wrong-authority");
    expect(loaded.logs).toContain("agent-kit discord interaction ack not delivered");
    expect(loaded.calls).toHaveLength(0);
  });

  it("claims and drops namespaced callbacks from non-telegram channels in before_dispatch", async () => {
    const loaded = await loadPluginWithIngress({});
    const result = await loaded.hooks.before_dispatch?.(
      { channel: "discord", content: `callback_data: ${LIVE_PV1_READY}`, body: `callback_data: ${LIVE_PV1_READY}`, senderId: LIVE_SENDER },
      { channelId: "discord", senderId: LIVE_SENDER },
    );
    expect(result).toEqual({ handled: true });
    expect(loaded.calls).toHaveLength(0);
  });

  it("claims the 2026-09-05 live pv1 ready callback via registerInteractiveHandler and does not create an LLM user_message", async () => {
    const loaded = await loadPluginWithIngress({});
    const dispatched = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: LIVE_PV1_READY,
      senderId: LIVE_SENDER,
      messageId: LIVE_MESSAGE_ID,
    });
    expect(dispatched).toMatchObject({ claimed: true, llmUserMessage: false, path: "interactive" });
    expect(loaded.calls).toHaveLength(1);
    expect(loaded.calls[0]?.[1]).toEqual([
      loaded.script,
      "--callback-data",
      LIVE_PV1_READY,
      "--pending-context",
      loaded.pendingContext,
      "--decision-log",
      loaded.decisionLog,
      "--output",
      loaded.issueReadyOutput,
      "--issue-ready-pending-context",
      loaded.issueReadyPending,
      "--issue-ready-log",
      loaded.issueReadyLog,
      "--issue-ready-output",
      loaded.issueReadyOutput,
      "--state-dir",
      loaded.stateDir,
      "--telegram-message-id",
      String(LIVE_MESSAGE_ID),
      "--telegram-sender-id",
      LIVE_SENDER,
    ]);
  });

  it("claims live pv1 reject and duplicate callbacks without write/merge action routing", async () => {
    const loaded = await loadPluginWithIngress({});
    for (const data of [LIVE_PV1_REJECT, LIVE_PV1_DUPLICATE]) {
      const dispatched = await simulateOpenClawTelegramCallbackQuery({
        interactive: loaded.interactive,
        hooks: loaded.hooks,
        data,
        senderId: LIVE_SENDER,
        messageId: LIVE_MESSAGE_ID,
      });
      expect(dispatched).toMatchObject({ claimed: true, llmUserMessage: false, path: "interactive" });
    }
    expect(loaded.calls).toHaveLength(2);
    expect((loaded.calls[0]?.[1] as string[])[2]).toBe(LIVE_PV1_REJECT);
    expect((loaded.calls[1]?.[1] as string[])[2]).toBe(LIVE_PV1_DUPLICATE);
  });

  it("replays the live pv1 ready callback through the same ingress and still does not become an LLM user_message", async () => {
    const loaded = await loadPluginWithIngress({});
    const first = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: LIVE_PV1_READY,
      senderId: LIVE_SENDER,
      messageId: LIVE_MESSAGE_ID,
    });
    const replay = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: LIVE_PV1_READY,
      senderId: LIVE_SENDER,
      messageId: LIVE_MESSAGE_ID,
    });
    expect(first.llmUserMessage).toBe(false);
    expect(replay.llmUserMessage).toBe(false);
    expect(loaded.calls).toHaveLength(2);
    expect((loaded.calls[1]?.[1] as string[])[2]).toBe(LIVE_PV1_READY);
  });

  it("falls back to before_dispatch for live callback_data pv1 content when interactive handlers are absent", async () => {
    const loaded = await loadPluginWithIngress({});
    const dispatched = await simulateOpenClawTelegramCallbackQuery({
      interactive: [],
      hooks: loaded.hooks,
      data: LIVE_PV1_READY,
      senderId: LIVE_SENDER,
      messageId: LIVE_MESSAGE_ID,
    });
    expect(dispatched).toMatchObject({ claimed: true, llmUserMessage: false, path: "before_dispatch" });
    expect(loaded.calls).toHaveLength(1);
    expect((loaded.calls[0]?.[1] as string[])[2]).toBe(LIVE_PV1_READY);
  });

  it("claims live pv1 callbacks even without kit runtimeConfig so they never become LLM text", async () => {
    const loaded = await loadPluginWithIngress({ runtimeConfigPath: null });
    const interactive = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: LIVE_PV1_READY,
      senderId: LIVE_SENDER,
      messageId: LIVE_MESSAGE_ID,
    });
    expect(interactive).toMatchObject({ claimed: true, llmUserMessage: false, path: "interactive" });
    expect(loaded.calls).toHaveLength(1);

    const fallback = await simulateOpenClawTelegramCallbackQuery({
      interactive: [],
      hooks: loaded.hooks,
      data: LIVE_PV1_READY,
      senderId: LIVE_SENDER,
      messageId: LIVE_MESSAGE_ID,
    });
    expect(fallback).toMatchObject({ claimed: true, llmUserMessage: false, path: "before_dispatch" });
    expect(loaded.calls).toHaveLength(2);
  });

  it("leaves ak and m8 namespaces on their existing claim paths", async () => {
    const loaded = await loadPluginWithIngress({});
    const m8 = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: "m8:v1:approve:DEC-PV1-009-PRODUCT-001",
      senderId: LIVE_SENDER,
      messageId: "580",
    });
    const ak = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: "ak:opaqueWriteToken",
      senderId: LIVE_SENDER,
      messageId: "1",
    });
    expect(m8).toMatchObject({ claimed: true, llmUserMessage: false, path: "interactive" });
    expect(ak).toMatchObject({ claimed: true, llmUserMessage: false, path: "interactive" });
    expect((loaded.calls[0]?.[1] as string[])[2]).toBe("m8:v1:approve:DEC-PV1-009-PRODUCT-001");
    expect(loaded.calls.some((call) => (call[1] as string[])?.includes("ak:opaqueWriteToken"))).toBe(false);
  });

  it("acks product and issue-ready callbacks after durable ingress and never creates callback_data user_message", async () => {
    const loaded = await loadPluginWithIngress({});
    const product = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: "m8:v1:approve:DEC-PV1-010-PRODUCT-001",
      senderId: LIVE_SENDER,
      messageId: "608",
    });
    const ready = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: LIVE_PV1_READY,
      senderId: LIVE_SENDER,
      messageId: LIVE_MESSAGE_ID,
    });
    expect(product).toMatchObject({ claimed: true, llmUserMessage: false, path: "interactive" });
    expect(ready).toMatchObject({ claimed: true, llmUserMessage: false, path: "interactive" });
    expect(product.acks).toContain("Approved");
    expect(ready.acks).toContain("Ready approved");
  });

  it("acks sender-not-allowed and ingress failure instead of looking dead", async () => {
    const loaded = await loadPluginWithIngress({});
    const denied = await simulateOpenClawTelegramCallbackQuery({
      interactive: loaded.interactive,
      hooks: loaded.hooks,
      data: "m8:v1:approve:DEC-PV1-010-PRODUCT-001",
      senderId: "999",
      messageId: "608",
    });
    expect(denied).toMatchObject({ claimed: true, llmUserMessage: false });
    expect(denied.acks.length).toBeGreaterThan(0);
    expect(denied.acks[0]).toMatch(/no longer active|Already processed|Conflicting/u);
  });

  it("maps durable callback results to user-visible ack text without treating ack as authority", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { telegramCallbackAckText } = await import("../scripts/telegram-response/openclaw-inbound.mjs");
    expect(telegramCallbackAckText({ result: "m8-decision-written", reasonCode: "m8-decision-written", stdout: '{"append_status":"appended","ack":"Approved"}' })).toBe("Approved");
    expect(telegramCallbackAckText({ result: "pv1-issue-decision-written", stdout: '{"append_status":"replayed","ack":"Already processed"}' })).toBe("Already processed");
    expect(telegramCallbackAckText({ result: "approved" })).toBe("Write approved");
    expect(telegramCallbackAckText({ result: "merged" })).toBe("Merge approved");
    expect(telegramCallbackAckText({ result: "merge-attempting" })).toBe("Merge approved — merging");
    expect(telegramCallbackAckText({ result: "merge-blocked", reasonCode: "merge-conflict" })).toBe("Merge blocked by conflict — repairing");
    expect(telegramCallbackAckText({ result: "merge-blocked", reasonCode: "merge-failed" })).toBe("Merge blocked by conflict — repairing");
    expect(telegramCallbackAckText({ reasonCode: "head-sha-changed" })).toBe("Updated PR requires approval");
    expect(telegramCallbackAckText({ result: "already-merged" })).toBe("Already merged");
    expect(telegramCallbackAckText({ result: "already-consumed" })).toBe("Already processed");
    expect(telegramCallbackAckText({ result: "already-completed" })).toBe("Already processed");
    expect(telegramCallbackAckText({ result: "deferred" })).toBe("Deferred — parked for maintenance");
    expect(telegramCallbackAckText({ result: "already-deferred" })).toBe("Already deferred");
    expect(telegramCallbackAckText({ reasonCode: "expired" })).toBe("This request is no longer active");
    expect(telegramCallbackAckText({ reasonCode: "sender-not-allowed" })).toBe("This request is no longer active");
    expect(telegramCallbackAckText({ reasonCode: "conflicting-decision" })).toBe("Conflicting decision already recorded");
  });
});
