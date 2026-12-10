import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

type PresentationButton = {
  label: string;
  value?: string;
  url?: string;
  action?: unknown;
  callbackData?: unknown;
  callback_data?: unknown;
};

type TelegramPresentation = {
  blocks: Array<{ type: string; buttons: PresentationButton[] }>;
};

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-m13-"));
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

function issue(state: string) {
  return { number: 15, state: "OPEN", labels: [state], isPullRequest: false, body: "SECRET issue body" };
}

describe("M-13 Telegram notification derivation", () => {
  it("derives approval-needed from analyzed issue and read-only claim", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deriveTelegramNotificationEvent } = await import("../scripts/telegram-notify/derive.mjs");
    const event = deriveTelegramNotificationEvent({
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issue: issue("agent:analyzed"),
      readOnlyClaim: { state: "analyzed", runId: "read-1", reasonCode: "issue-analyzed" },
      writeClaim: null,
    });
    expect(event).toMatchObject({ eventType: "approval-needed", issueNumber: 15, repositoryName: "BookShelf" });
    expect(event.message).toBe(
      "Agent analysis completed\nRepository: BookShelf\nIssue: #15\nState: approval needed\nAction: review the Issue and approve write if appropriate",
    );
  });

  it("derives pr-open with PR number and terminal stopped events with safe reason codes", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deriveTelegramNotificationEvent } = await import("../scripts/telegram-notify/derive.mjs");
    expect(
      deriveTelegramNotificationEvent({
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issue: issue("agent:pr-open"),
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        writeClaim: { state: "pr-open", runId: "write-1", pullRequestNumber: 16, qualityGateResult: "WARN", verificationResult: "PASS" },
      }),
    ).toMatchObject({
      eventType: "pr-open",
      pullRequestNumber: 16,
      message:
        "Agent PR ready\nRepository: BookShelf\nIssue: #15\nPR: #16\nVerification: PASS\nQuality Gate: WARN\nHuman review required",
    });
    expect(
      deriveTelegramNotificationEvent({
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issue: issue("agent:blocked"),
        readOnlyClaim: { state: "blocked", runId: "read-1", reasonCode: "unsafe\nraw" },
        writeClaim: null,
      })?.message,
    ).toContain("Reason: unsafe-raw");
    expect(
      deriveTelegramNotificationEvent({
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issue: issue("agent:failed"),
        readOnlyClaim: { state: "failed", runId: "read-1", reasonCode: "token=SECRET" },
        writeClaim: null,
      })?.message,
    ).toContain("Reason: token-SECRET");
  });

  it("does not derive events for running, implementing, invalid states, or approval with a write claim", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deriveTelegramNotificationEvent } = await import("../scripts/telegram-notify/derive.mjs");
    for (const label of ["agent:running", "agent:implementing", "agent:ready", "agent:done"]) {
      expect(deriveTelegramNotificationEvent({ repoKey: "bookshelf", githubRepo: "kyamada1928/BookShelf", issue: issue(label), readOnlyClaim: null, writeClaim: null })).toBeNull();
    }
    expect(
      deriveTelegramNotificationEvent({
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issue: { ...issue("agent:analyzed"), labels: ["agent:analyzed", "agent:failed"] },
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        writeClaim: null,
      }),
    ).toBeNull();
    expect(
      deriveTelegramNotificationEvent({
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        issue: issue("agent:analyzed"),
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        writeClaim: { state: "approved", runId: "write-1" },
      }),
    ).toBeNull();
  });

  it("sends PR ready with review and human merge buttons", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    let capturedPresentation: TelegramPresentation = { blocks: [] };
    const result = await deliverTelegramNotification({
      stateRoot,
      event: {
        repoKey: "bookshelf",
        githubRepo: "kyamada1928/BookShelf",
        repositoryName: "BookShelf",
        issueNumber: 15,
        eventType: "pr-open",
        claimRunId: "write-1",
        pullRequestNumber: 20,
        expectedHeadSha: "a".repeat(40),
        approvalContextDigest: "b".repeat(64),
        qualityGateResult: "WARN",
        qualityGateDigest: "c".repeat(64),
        verificationResult: "PASS",
        verificationDigest: "d".repeat(64),
        baseBranch: "main",
        failureCount: 0,
        message: "safe",
      },
      send: async (_message: string, options: { presentation: TelegramPresentation }) => {
        capturedPresentation = options.presentation;
        return { provider: "telegram", messageId: "tg-pr" };
      },
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });
    expect(result).toMatchObject({ result: "delivered", actionInteractionCreated: true });
    const buttons = capturedPresentation.blocks[0]?.buttons ?? [];
    expect(buttons.map((button) => button.label)).toEqual(["PRを確認", "レビュー済み・マージ", "⏸ 保留"]);
    expect(buttons[0]).toEqual({ label: "PRを確認", url: "https://github.com/kyamada1928/BookShelf/pull/20" });
    expect(buttons[1]?.value).toMatch(/^ak:/);
    expect(String(buttons[1]?.value)).not.toMatch(/BookShelf|kyamada1928|issue-?15|pr-?20|aaaaaaaa|merge:/u);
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
    const merge = interactions.find((interaction) => interaction.allowedActions?.includes("merge"));
    expect(merge?.telegramMessageReference).toEqual({ provider: "telegram", messageId: "tg-pr" });
  });
});

describe("M-13 Telegram notification delivery", () => {
  it("dry-run returns safe metadata without delivery state mutation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const result = await deliverTelegramNotification({
      stateRoot,
      dryRun: true,
      event: { repoKey: "bookshelf", githubRepo: "kyamada1928/BookShelf", repositoryName: "BookShelf", issueNumber: 15, eventType: "pr-open", claimRunId: "write-1", pullRequestNumber: 16, message: "SECRET message" },
      send: async () => {
        throw new Error("send must not run");
      },
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });
    expect(result).toMatchObject({ result: "dry-run", deliveryAttempted: false, delivered: false, deduplicated: false });
    await expect(fs.stat(path.join(stateRoot, "notifications"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("deduplicates successful events and allows explicit retry after failure", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const event = { repoKey: "bookshelf", githubRepo: "kyamada1928/BookShelf", repositoryName: "BookShelf", issueNumber: 15, eventType: "pr-open", claimRunId: "write-1", pullRequestNumber: 16, message: "safe" };
    let sends = 0;
    const first = await deliverTelegramNotification({ stateRoot, event, send: async () => { sends += 1; throw new Error("chat 123 token SECRET raw"); } });
    expect(first).toMatchObject({ result: "delivery-failed", deliveryAttempted: true, delivered: false, deduplicated: false, reasonCode: "telegram-send-failed" });
    const second = await deliverTelegramNotification({ stateRoot, event, send: async () => { sends += 1; } });
    const third = await deliverTelegramNotification({ stateRoot, event, send: async () => { sends += 1; } });
    expect(second).toMatchObject({ result: "delivered", delivered: true, deduplicated: false });
    expect(third).toMatchObject({ result: "already-delivered", delivered: true, deduplicated: true, deliveryAttempted: false });
    expect(sends).toBe(2);
    expect(JSON.stringify(first)).not.toMatch(/SECRET|123|safe/);
  });

  it("sends approval-needed with OpenClaw 2026.7 inline button presentation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const event = {
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      repositoryName: "BookShelf",
      issueNumber: 15,
      eventType: "approval-needed",
      claimRunId: "read-1",
      message: "safe",
    };
    let capturedPresentation: TelegramPresentation = { blocks: [] };
    const result = await deliverTelegramNotification({
      stateRoot,
      event,
      send: async (_message: string, options: { presentation: TelegramPresentation }) => {
        capturedPresentation = options.presentation;
        return { provider: "telegram", messageId: "tg-1" };
      },
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });

    expect(result).toMatchObject({ result: "delivered", actionInteractionCreated: true });
    const buttons = capturedPresentation.blocks[0]?.buttons ?? [];
    expect(buttons.map((button) => button.label)).toEqual([
      "承認して実行",
      "今回は見送る",
      "⏸ 保留",
      "補足を送る",
      "GitHubで確認",
    ]);
    expect(buttons.slice(0, 4).every((button) => typeof button.value === "string" && button.value.startsWith("ak:"))).toBe(true);
    expect(buttons.slice(0, 4).every((button) => !button.action && !button.callbackData && !button.callback_data)).toBe(true);
    expect(buttons[4]).toEqual({ label: "GitHubで確認", url: "https://github.com/kyamada1928/BookShelf/issues/15" });
    const callbackData = buttons.slice(0, 4).map((button) => button.value).join("\n");
    expect(callbackData).not.toMatch(/BookShelf|kyamada1928|issue-?15|approve|decline|stop|answer|read-1/u);
    expect(JSON.stringify(capturedPresentation)).not.toMatch(/SECRET|chat|sender/u);
  });

  it("explicit resend replaces stale pending approval tokens and emits a fresh action card", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { deliverTelegramNotification } = await import("../scripts/telegram-notify/delivery.mjs");
    const stateRoot = await tempState();
    const event = {
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      repositoryName: "BookShelf",
      issueNumber: 15,
      eventType: "approval-needed",
      claimRunId: "read-1",
      message: "safe",
    };
    let sends = 0;
    const first = await deliverTelegramNotification({
      stateRoot,
      event,
      send: async () => {
        sends += 1;
        return { provider: "telegram", messageId: "old-text-only" };
      },
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });
    const second = await deliverTelegramNotification({
      stateRoot,
      event,
      resend: true,
      send: async (_message: string, options: { presentation: TelegramPresentation }) => {
        sends += 1;
        expect(options.presentation.blocks[0]?.buttons.slice(0, 2).map((button) => button.label)).toEqual(["承認して実行", "今回は見送る"]);
        return { provider: "telegram", messageId: "new-card" };
      },
      now: () => new Date("2026-07-29T00:01:00.000Z"),
    });

    expect(first).toMatchObject({ result: "delivered", actionInteractionCreated: true });
    expect(second).toMatchObject({ result: "delivered", actionInteractionCreated: true, replacedActionInteractions: 4 });
    expect(sends).toBe(2);

    const actionRoot = path.join(stateRoot, "notifications", "actions");
    const states: string[] = [];
    for (const shard of await fs.readdir(actionRoot)) {
      for (const digest of await fs.readdir(path.join(actionRoot, shard))) {
        const interaction = JSON.parse(await fs.readFile(path.join(actionRoot, shard, digest, "interaction.json"), "utf8"));
        states.push(interaction.state);
      }
    }
    expect(states.filter((state) => state === "replaced")).toHaveLength(4);
    expect(states.filter((state) => state === "pending")).toHaveLength(4);
  });
});

describe("M-13 Telegram CLI and pipeline integration", () => {
  it("rejects arbitrary message, unknown options, duplicates, and positional arguments", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { parseTelegramNotifyArgs } = await import("../scripts/telegram-notify/cli.mjs");
    expect(() => parseTelegramNotifyArgs(["--repo-key", "bookshelf", "--issue", "15", "--message", "hi"])).toThrow("Unsupported option");
    expect(() => parseTelegramNotifyArgs(["--repo-key", "bookshelf", "--issue", "15", "extra"])).toThrow("Unexpected positional");
    expect(() => parseTelegramNotifyArgs(["--repo-key", "bookshelf", "--repo-key", "other", "--issue", "15"])).toThrow("Duplicate option");
    expect(() => parseTelegramNotifyArgs(["--repo-key", "bookshelf", "--issue", "0"])).toThrow("Invalid issue number");
  });

  it("does not fail write pipeline success when notification delivery fails", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber: 15,
      readiness: () => ({ result: "ready" }),
      write: () => ({ result: "implemented" }),
      commit: () => ({ result: "committed", commitSha: "a".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/safe/worktree", runId: "run-1" }),
      qualityGate: () => ({ result: "PASS" }),
      publish: () => ({ result: "pr-open", claimState: "pr-open", issueState: "agent:pr-open", pullRequestNumber: 16 }),
      notify: async () => ({ result: "delivery-failed", reasonCode: "telegram-send-failed" }),
    });
    expect(result).toMatchObject({ result: "pr-open", notification: { result: "delivery-failed" } });
  });

  it("does not mention auto merge or issue close in notifier implementation", async () => {
    const source = await fs.readFile("scripts/telegram-notify/delivery.mjs", "utf8").catch(() => "");
    expect(source).not.toMatch(/auto merge|close issue|state.*closed/i);
  });

  it("extracts a safe Telegram message reference from OpenClaw JSON when available", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { extractTelegramMessageReference } = await import("../scripts/telegram-notify/transport.mjs");
    expect(extractTelegramMessageReference(JSON.stringify({ ok: true, result: { message_id: 12345 } }))).toEqual({
      provider: "telegram",
      messageId: "12345",
    });
    expect(extractTelegramMessageReference("[telegram] diagnostic\n{\"payload\":{\"messageId\":\"abc123\"}}\n")).toEqual({
      provider: "telegram",
      messageId: "abc123",
    });
    expect(extractTelegramMessageReference(JSON.stringify({ id: "bad\nid" }))).toBeNull();
    expect(extractTelegramMessageReference("not json")).toBeNull();
  });

  it("passes inline action presentation through the OpenClaw CLI transport", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { sendTelegramViaOpenClaw } = await import("../scripts/telegram-notify/transport.mjs");
    const calls: Array<{ command: string; args: string[] }> = [];
    const result = await sendTelegramViaOpenClaw("safe", {
      env: { AGENT_KIT_TELEGRAM_TARGET: "telegram:12345", AGENT_KIT_OPENCLAW_BIN: "openclaw-test" },
      presentation: { blocks: [{ type: "buttons", buttons: [{ label: "承認", value: "ak:opaque_token" }, { label: "却下", value: "ak:opaque_decline" }] }] },
      spawnSync: (command: string, args: string[]) => {
        calls.push({ command, args });
        return { status: 0, stdout: JSON.stringify({ result: { message_id: 42 } }), stderr: "" };
      },
    });
    expect(result).toEqual({ provider: "telegram", messageId: "42" });
    expect(calls[0]?.command).toBe("openclaw-test");
    const args = calls[0]?.args ?? [];
    expect(args).toContain("--presentation");
    const presentationArg = args[args.indexOf("--presentation") + 1];
    expect(presentationArg).toBeDefined();
    const presentation = JSON.parse(String(presentationArg)) as TelegramPresentation;
    expect(presentation.blocks[0]?.buttons.map((button: PresentationButton) => button.label)).toEqual(["承認", "却下"]);
  });

  it("passes terminal presentation without buttons through the OpenClaw edit transport", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { editTelegramMessageViaOpenClaw } = await import("../scripts/telegram-notify/transport.mjs");
    let args: string[] = [];
    const result = await editTelegramMessageViaOpenClaw("✅ マージ完了", {
      telegramMessageReference: { provider: "telegram", messageId: "12345" },
      presentation: { blocks: [] },
      env: { ...process.env, AGENT_KIT_TELEGRAM_TARGET: "100" },
      spawnSync: (_cmd: string, argv: string[]) => {
        args = argv;
        return { status: 0, stdout: "{\"message_id\":12345}", stderr: "" };
      },
    });
    expect(result).toEqual({ provider: "telegram", messageId: "12345" });
    expect(args).toContain("edit");
    expect(args).toContain("--message-id");
    expect(args[args.indexOf("--message-id") + 1]).toBe("12345");
    expect(JSON.parse(String(args[args.indexOf("--presentation") + 1]))).toEqual({ blocks: [] });
  });

  it("resolves Telegram target from explicit env or trusted OpenClaw allowFrom without exposing group routing", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { resolveTelegramTarget } = await import("../scripts/telegram-notify/transport.mjs");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-openclaw-config-"));
    tempDirs.push(dir);
    const configPath = path.join(dir, "openclaw.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        channels: {
          telegram: {
            allowFrom: ["telegram:12345"],
            groupAllowFrom: ["telegram:99999"],
          },
        },
      }),
    );
    expect(resolveTelegramTarget({ AGENT_KIT_TELEGRAM_TARGET: "@operator", OPENCLAW_CONFIG: configPath })).toBe("@operator");
    expect(resolveTelegramTarget({ OPENCLAW_CONFIG: configPath })).toBe("12345");
  });

  it("production notifier forwards action-card presentation to the transport send function", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runTelegramNotify } = await import("../scripts/telegram-notify/run.mjs");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-run-notify-"));
    tempDirs.push(dir);
    const repoPath = path.join(dir, "BookShelf");
    const stateRoot = path.join(dir, "state");
    const mapFile = path.join(dir, "repo-map.json");
    await fs.mkdir(repoPath);
    await fs.mkdir(path.join(repoPath, ".git"));
    await fs.mkdir(stateRoot);
    await fs.mkdir(path.join(dir, "kit"));
    await fs.writeFile(mapFile, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repoPath } }));
    await fs.mkdir(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-15"), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-15", "claim.json"),
      JSON.stringify({
        schemaVersion: 1,
        runId: "read-1",
        pid: 123,
        createdAt: "2026-07-29T00:00:00.000Z",
        state: "analyzed",
        repositoryOwner: "kyamada1928",
        repositoryName: "BookShelf",
        issueNumber: 15,
      }),
    );

    let capturedPresentation: TelegramPresentation = { blocks: [] };
    const result = await runTelegramNotify({
      repoKey: "bookshelf",
      issueNumber: 15,
      env: {
        NODE_ENV: "test",
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: mapFile,
        AGENT_KIT_ALLOWED_REPOS: repoPath,
        AGENT_KIT_STATE_ROOT: stateRoot,
      },
      kitRoot: path.join(dir, "kit"),
      execText: (command: string, args: string[]) => {
        if (command === "git" && args.join(" ") === "remote get-url origin") return "https://github.com/kyamada1928/BookShelf.git";
        if (command === "gh" && args.join(" ") === "api user --jq .login") return "kyamada1928";
        if (command === "gh" && args[0] === "repo") return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "WRITE" });
        if (command === "gh" && args[0] === "api" && args[1] === "repos/kyamada1928/BookShelf/issues/15") {
          return JSON.stringify({ number: 15, state: "open", labels: [{ name: "agent:analyzed" }], pull_request: undefined });
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      },
      send: async (_message: string, options: { presentation: TelegramPresentation }) => {
        capturedPresentation = options.presentation;
        return { provider: "telegram", messageId: "tg-run" };
      },
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });

    expect(result).toMatchObject({ result: "delivered", actionInteractionCreated: true });
    const presentation = capturedPresentation;
    expect(presentation.blocks[0]?.buttons.map((button: PresentationButton) => button.label)).toEqual([
      "承認して実行",
      "今回は見送る",
      "⏸ 保留",
      "補足を送る",
      "GitHubで確認",
    ]);
  });

  it("rejects missing, malformed, or ambiguous Telegram target configuration", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { resolveTelegramTarget } = await import("../scripts/telegram-notify/transport.mjs");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-openclaw-config-bad-"));
    tempDirs.push(dir);
    const missing = path.join(dir, "missing.json");
    const ambiguous = path.join(dir, "ambiguous.json");
    const malformed = path.join(dir, "malformed.json");
    await fs.writeFile(ambiguous, JSON.stringify({ channels: { telegram: { allowFrom: ["telegram:1", "telegram:2"] } } }));
    await fs.writeFile(malformed, JSON.stringify({ channels: { telegram: { allowFrom: ["bad\ntarget"] } } }));
    expect(() => resolveTelegramTarget({ OPENCLAW_CONFIG: missing })).toThrow("AGENT_KIT_TELEGRAM_TARGET is required");
    expect(() => resolveTelegramTarget({ OPENCLAW_CONFIG: ambiguous })).toThrow("AGENT_KIT_TELEGRAM_TARGET is required");
    expect(() => resolveTelegramTarget({ OPENCLAW_CONFIG: malformed })).toThrow("AGENT_KIT_TELEGRAM_TARGET is required");
    expect(() => resolveTelegramTarget({ AGENT_KIT_TELEGRAM_TARGET: "bad\ntarget" })).toThrow("AGENT_KIT_TELEGRAM_TARGET is invalid");
  });
});
