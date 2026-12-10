import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.resetModules();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePending(stateDir: string, extra: Record<string, unknown> = {}) {
  fs.mkdirSync(stateDir, { recursive: true });
  const pendingContext = path.join(stateDir, "production-v1-current-pending-decision-context.json");
  fs.writeFileSync(
    pendingContext,
    `${JSON.stringify(
      {
        decision_id: "DEC-CFB-DLSM-V1-148-DLSM-V1-M2",
        fingerprint: "sha256:d78f1c85648238c9534c39907e734d304de71d17e9c2b9cbcb20dc7ee4aefafb",
        discord_message_id: "1000000000000000018",
        ...extra,
      },
      null,
      2,
    )}\n`,
  );
  return pendingContext;
}

function writeScript(repoRoot: string) {
  const script = path.join(repoRoot, "scripts", "m8_callback_ingress.py");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "#!/usr/bin/env python3\n");
  return script;
}

function loadIngress() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  return import("../scripts/human-decision-transport/idea-foundry-ingress.mjs");
}

const DISCORD_DELIVERY = {
  messageId: "1000000000000000018",
  channelId: "1000000000000000009",
  guildId: "1000000000000000005",
  userId: "1000000000000000004",
};

describe("idea-foundry ingress canonical runtime state", () => {
  it("uses an explicit ideaFoundryM8.stateDir as the production-v1 root", async () => {
    const stateDir = path.join(tempDir("if-explicit-"), "production-v1");
    const { ideaFoundryIngressConfig } = await loadIngress();

    const ingress = ideaFoundryIngressConfig(
      { integrations: { ideaFoundryM8: { stateDir } } },
      { HOME: "/unused-home" },
    );

    expect(ingress.stateDir).toBe(stateDir);
    expect(ingress.pendingContext).toBe(
      path.join(stateDir, "production-v1-current-pending-decision-context.json"),
    );
    expect(ingress.decisionLog).toBe(path.join(stateDir, "m8-telegram-product-decisions-log.json"));
    expect(ingress.output).toBe(
      path.join(stateDir, "production-v1-product-decision-callback.json"),
    );
    expect(ingress.issueReadyPending).toBe(
      path.join(stateDir, "production-v1-current-pending-issue-ready-context.json"),
    );
  });

  it("resolves XDG_STATE_HOME/idea-foundry/production-v1 when stateDir is unset", async () => {
    const xdg = tempDir("if-xdg-");
    const { ideaFoundryIngressConfig } = await loadIngress();

    const ingress = ideaFoundryIngressConfig({}, { XDG_STATE_HOME: xdg, HOME: "/unused-home" });

    expect(ingress.stateDir).toBe(path.join(xdg, "idea-foundry", "production-v1"));
    expect(ingress.pendingContext).toBe(
      path.join(
        xdg,
        "idea-foundry",
        "production-v1",
        "production-v1-current-pending-decision-context.json",
      ),
    );
  });

  it("defaults to ~/.local/state/idea-foundry/production-v1", async () => {
    const home = tempDir("if-home-");
    const { ideaFoundryIngressConfig } = await loadIngress();

    const ingress = ideaFoundryIngressConfig({}, { HOME: home });

    expect(ingress.stateDir).toBe(
      path.join(home, ".local", "state", "idea-foundry", "production-v1"),
    );
    expect(ingress.pendingContext).toBe(
      path.join(
        home,
        ".local",
        "state",
        "idea-foundry",
        "production-v1",
        "production-v1-current-pending-decision-context.json",
      ),
    );
  });

  it("treats IDEA_FOUNDRY_STATE_ROOT as the parent of production-v1", async () => {
    const root = tempDir("if-env-root-");
    const { ideaFoundryIngressConfig } = await loadIngress();

    const ingress = ideaFoundryIngressConfig(
      {},
      { IDEA_FOUNDRY_STATE_ROOT: root, XDG_STATE_HOME: "/unused-xdg", HOME: "/unused-home" },
    );

    expect(ingress.stateDir).toBe(path.join(root, "production-v1"));
    expect(ingress.pendingContext).toBe(
      path.join(root, "production-v1", "production-v1-current-pending-decision-context.json"),
    );
  });

  it("prefers LOOP_ENGINEERING_PRODUCT_STATE_ROOT over IDEA_FOUNDRY_STATE_ROOT and XDG", async () => {
    const loopRoot = tempDir("if-loop-root-");
    const ideaRoot = tempDir("if-idea-root-");
    const xdg = tempDir("if-xdg-loses-");
    const { ideaFoundryIngressConfig } = await loadIngress();

    const ingress = ideaFoundryIngressConfig(
      {},
      {
        LOOP_ENGINEERING_PRODUCT_STATE_ROOT: loopRoot,
        IDEA_FOUNDRY_STATE_ROOT: ideaRoot,
        XDG_STATE_HOME: xdg,
        HOME: "/unused-home",
      },
    );

    expect(ingress.stateDir).toBe(path.join(loopRoot, "production-v1"));
    expect(ingress.stateDir).not.toBe(path.join(ideaRoot, "production-v1"));
    expect(ingress.stateDir).not.toBe(path.join(xdg, "idea-foundry", "production-v1"));
  });

  it("does not use the deprecated docs path when only a legacy copy exists", async () => {
    const repoRoot = tempDir("if-legacy-docs-");
    const docs = path.join(repoRoot, "docs");
    writePending(docs);
    writeScript(repoRoot);
    const home = tempDir("if-legacy-home-");
    const { ideaFoundryIngressConfig, processIdeaFoundryDecisionCallback } = await loadIngress();
    const env = { HOME: home };

    const ingress = ideaFoundryIngressConfig(
      { integrations: { ideaFoundryM8: { repoRoot } } },
      env,
    );
    expect(ingress.pendingContext).not.toBe(
      path.join(docs, "production-v1-current-pending-decision-context.json"),
    );
    expect(ingress.pendingContext).toBe(
      path.join(
        home,
        ".local",
        "state",
        "idea-foundry",
        "production-v1",
        "production-v1-current-pending-decision-context.json",
      ),
    );

    const result = processIdeaFoundryDecisionCallback({
      data: "m8:v1:approve:DEC-CFB-DLSM-V1-148-DLSM-V1-M2",
      transport: "discord",
      delivery: DISCORD_DELIVERY,
      config: { integrations: { ideaFoundryM8: { repoRoot } } },
      env,
      spawn: () => {
        throw new Error("legacy-docs-only must fail closed without spawning");
      },
    });

    expect(result).toMatchObject({
      result: "rejected",
      reasonCode: "m8-ingress-missing",
    });
  });

  it("rejects with m8-ingress-missing when the canonical pending context is absent", async () => {
    const home = tempDir("if-missing-");
    const repoRoot = tempDir("if-missing-repo-");
    writeScript(repoRoot);
    const { processIdeaFoundryDecisionCallback } = await loadIngress();

    const result = processIdeaFoundryDecisionCallback({
      data: "m8:v1:approve:DEC-CFB-DLSM-V1-148-DLSM-V1-M2",
      transport: "discord",
      delivery: DISCORD_DELIVERY,
      config: { integrations: { ideaFoundryM8: { repoRoot } } },
      env: { HOME: home },
      spawn: () => {
        throw new Error("missing canonical context must not spawn");
      },
    });

    expect(result).toMatchObject({
      result: "rejected",
      reasonCode: "m8-ingress-missing",
    });
  });

  it("spawns against canonical state when docs copies are absent", async () => {
    const home = tempDir("if-canonical-only-");
    const stateDir = path.join(home, ".local", "state", "idea-foundry", "production-v1");
    const pendingContext = writePending(stateDir);
    const repoRoot = tempDir("if-repo-no-docs-");
    const script = writeScript(repoRoot);
    const calls: string[][] = [];
    const { processIdeaFoundryDecisionCallback } = await loadIngress();

    const result = processIdeaFoundryDecisionCallback({
      data: "m8:v1:approve:DEC-CFB-DLSM-V1-148-DLSM-V1-M2",
      transport: "discord",
      delivery: DISCORD_DELIVERY,
      config: { integrations: { ideaFoundryM8: { repoRoot } } },
      env: { HOME: home },
      spawn: (_cmd: string, argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: '{"append_status":"dry-run"}\n', stderr: "" };
      },
    });

    expect(result).toMatchObject({
      result: "m8-decision-written",
      reasonCode: "m8-decision-written",
      appendStatus: "dry-run",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(script);
    expect(calls[0]).toContain(pendingContext);
    expect(calls[0]?.[calls[0]!.indexOf("--state-dir") + 1]).toBe(stateDir);
    expect(calls[0]).not.toContain(
      path.join(repoRoot, "docs", "production-v1-current-pending-decision-context.json"),
    );
  });

  it("prefers canonical state when a stale docs copy also exists", async () => {
    const home = tempDir("if-both-");
    const stateDir = path.join(home, ".local", "state", "idea-foundry", "production-v1");
    const pendingContext = writePending(stateDir, { source: "canonical" });
    const repoRoot = tempDir("if-stale-docs-");
    writePending(path.join(repoRoot, "docs"), { source: "stale-docs" });
    writeScript(repoRoot);
    const calls: string[][] = [];
    const { processIdeaFoundryDecisionCallback } = await loadIngress();

    processIdeaFoundryDecisionCallback({
      data: "m8:v1:approve:DEC-CFB-DLSM-V1-148-DLSM-V1-M2",
      transport: "discord",
      delivery: DISCORD_DELIVERY,
      config: { integrations: { ideaFoundryM8: { repoRoot } } },
      env: { HOME: home },
      spawn: (_cmd: string, argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: '{"append_status":"dry-run"}\n', stderr: "" };
      },
    });

    expect(calls[0]).toContain(pendingContext);
    expect(calls[0]).not.toContain(
      path.join(repoRoot, "docs", "production-v1-current-pending-decision-context.json"),
    );
  });

  it("still forwards Discord binding fields without appending a decision in unit tests", async () => {
    const stateDir = path.join(tempDir("if-binding-"), "production-v1");
    writePending(stateDir);
    const repoRoot = tempDir("if-binding-repo-");
    writeScript(repoRoot);
    const calls: string[][] = [];
    const { processIdeaFoundryDecisionCallback } = await loadIngress();

    const result = processIdeaFoundryDecisionCallback({
      data: "m8:v1:approve:DEC-CFB-DLSM-V1-148-DLSM-V1-M2",
      transport: "discord",
      delivery: DISCORD_DELIVERY,
      config: { integrations: { ideaFoundryM8: { repoRoot, stateDir } } },
      env: { HOME: tempDir("if-binding-home-") },
      spawn: (_cmd: string, argv: string[]) => {
        calls.push(argv);
        return { status: 0, stdout: '{"append_status":"dry-run"}\n', stderr: "" };
      },
    });

    expect(result.appendStatus).toBe("dry-run");
    const argv = calls[0]!;
    expect(argv).toContain("m8:v1:approve:DEC-CFB-DLSM-V1-148-DLSM-V1-M2");
    expect(argv[argv.indexOf("--transport") + 1]).toBe("discord");
    expect(argv[argv.indexOf("--discord-message-id") + 1]).toBe("1000000000000000018");
    expect(argv[argv.indexOf("--discord-channel-id") + 1]).toBe("1000000000000000009");
    expect(argv[argv.indexOf("--discord-guild-id") + 1]).toBe("1000000000000000005");
    expect(argv[argv.indexOf("--discord-user-id") + 1]).toBe("1000000000000000004");
  });
});
