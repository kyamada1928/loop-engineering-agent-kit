import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

type Json = Record<string, unknown>;

async function tempState(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-kit-rollback-check-"));
  tempDirs.push(dir);
  const stateRoot = path.join(dir, "state");
  await fs.mkdir(stateRoot);
  return stateRoot;
}

async function modules() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const bridge = await import("../scripts/telegram-actions/bridge.mjs");
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  const check = await import("../scripts/human-decision-transport/rollback-check.mjs");
  return { ...bridge, ...check };
}

function writeEvent(issueNumber: number): Json {
  return {
    repoKey: "bookshelf",
    githubRepo: "kyamada1928/BookShelf",
    issueNumber,
    eventType: "approval-needed",
    claimRunId: `read-${issueNumber}`,
    approvalContextDigest: `ctx-${issueNumber}`,
    message: "Write approval",
  };
}

async function mintDecision(stateRoot: string, issueNumber: number, provider: "telegram" | "discord") {
  const m = await modules();
  const reference = provider === "telegram" ? { provider, messageId: "900" } : { provider, messageId: "pending" };
  return ["approve", "decline", "defer"].map((action) =>
    m.createActionInteraction({ stateRoot, event: writeEvent(issueNumber), telegramMessageReference: reference, allowedActions: [action] }),
  ) as Array<Json & { token: string; tokenDigest: string }>;
}

async function setInteractionState(stateRoot: string, digest: string, state: string) {
  const file = path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json");
  const interaction = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, `${JSON.stringify({ ...interaction, state }, null, 2)}\n`);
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

describe("human decision rollback check", () => {
  it("passes with no canonical decisions", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    expect(m.rollbackCheck(stateRoot)).toMatchObject({ result: "PASS", reasonCode: null, unresolvedDiscordOrigin: 0, decisions: [] });
  });

  it("passes when every unresolved decision already has a Telegram card", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    await mintDecision(stateRoot, 77, "telegram");
    expect(m.rollbackCheck(stateRoot)).toMatchObject({ result: "PASS", unresolvedDiscordOrigin: 0 });
  });

  it("blocks on an unresolved decision minted under Discord authority without exposing tokens", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    await mintDecision(stateRoot, 77, "telegram");
    const discord = await mintDecision(stateRoot, 78, "discord");
    const result = m.rollbackCheck(stateRoot);
    expect(result).toMatchObject({
      result: "BLOCK",
      reasonCode: "unresolved-discord-origin-decisions",
      unresolvedDiscordOrigin: 1,
      decisions: [{ repository: "kyamada1928/BookShelf", issueNumber: 78, eventType: "approval-needed" }],
    });
    expect(result.decisions[0].decisionId).toMatch(/^hd_[a-f0-9]{40}$/);
    expect([...result.decisions[0].actions].sort()).toEqual(["approve", "decline", "defer"]);
    const serialized = JSON.stringify(result);
    for (const interaction of discord) {
      expect(serialized).not.toContain(interaction.token);
      expect(serialized).not.toContain(interaction.tokenDigest);
    }
  });

  it("judges the current generation: a Telegram-provider generation without a recorded Telegram card blocks", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    ["approve", "decline"].map((action) =>
      m.createActionInteraction({ stateRoot, event: writeEvent(79), telegramMessageReference: { provider: "telegram", messageId: "pending" }, allowedActions: [action] }),
    );
    const discord = await mintDecision(stateRoot, 78, "discord");
    const result = m.rollbackCheck(stateRoot);
    expect(result).toMatchObject({ result: "BLOCK", unresolvedDiscordOrigin: 2 });
    const byIssue = Object.fromEntries(result.decisions.map((decision: Json) => [decision.issueNumber, decision]));
    expect(byIssue[79]).toMatchObject({ blocker: "telegram-card-missing", generation: 1 });
    expect(byIssue[78]).toMatchObject({ blocker: "discord-origin-generation", generation: 1 });
    expect(JSON.stringify(result)).not.toContain(discord[0]!.tokenDigest);
  });

  it("passes once the Discord-origin decision is resolved (deferred counts as resolved)", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const discord = await mintDecision(stateRoot, 78, "discord");
    const defer = discord.find((interaction) => (interaction.allowedActions as string[])[0] === "defer");
    if (!defer) throw new Error("defer interaction missing");
    await setInteractionState(stateRoot, defer.tokenDigest, "deferred");
    expect(m.rollbackCheck(stateRoot)).toMatchObject({ result: "PASS", unresolvedDiscordOrigin: 0 });
  });

  it("never writes state", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    await mintDecision(stateRoot, 77, "telegram");
    await mintDecision(stateRoot, 78, "discord");
    const before = await snapshot(stateRoot);
    m.rollbackCheck(stateRoot);
    const lines: string[] = [];
    m.main(["--runtime-config", "/unused/runtime.json"], { readConfig: () => ({ schemaVersion: 1, stateRoot }), stdout: { write: (line: string) => lines.push(line) } });
    expect(await snapshot(stateRoot)).toEqual(before);
  });

  it("CLI exits 0 on PASS, 2 on BLOCK, and rejects unknown arguments", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const lines: string[] = [];
    const options = { readConfig: () => ({ schemaVersion: 1, stateRoot }), stdout: { write: (line: string) => lines.push(line) } };
    expect(m.main(["--runtime-config", "/unused/runtime.json"], options)).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ check: "human-decision-rollback", result: "PASS" });
    await mintDecision(stateRoot, 78, "discord");
    expect(m.main(["--runtime-config", "/unused/runtime.json"], options)).toBe(2);
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ result: "BLOCK", unresolvedDiscordOrigin: 1 });
    const errors: string[] = [];
    expect(m.main(["--resend"], { ...options, stderr: { write: (line: string) => errors.push(line) } })).toBe(1);
    expect(m.main([], { ...options, stderr: { write: (line: string) => errors.push(line) } })).toBe(1);
    expect(errors.join("")).toMatch(/Usage/);
    expect(JSON.parse(lines[2] ?? "")).toMatchObject({ result: "ERROR", reasonCode: "usage" });
  });

  it("fails closed (exit 1) when the state root is missing instead of passing on an empty ledger", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const lines: string[] = [];
    const missing = path.join(stateRoot, "does-not-exist");
    expect(m.main(["--runtime-config", "/unused/runtime.json"], { readConfig: () => ({ schemaVersion: 1, stateRoot: missing }), stdout: { write: (line: string) => lines.push(line) } })).toBe(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ result: "ERROR", reasonCode: "state-root-invalid" });
  });

  it("fails closed (exit 1) when an interaction file cannot be read", async () => {
    const m = await modules();
    const stateRoot = await tempState();
    const [interaction] = await mintDecision(stateRoot, 78, "discord");
    const digest = interaction?.tokenDigest ?? "";
    await fs.writeFile(path.join(stateRoot, "notifications", "actions", digest.slice(0, 2), digest, "interaction.json"), "{ not json");
    const lines: string[] = [];
    expect(m.main(["--runtime-config", "/unused/runtime.json"], { readConfig: () => ({ schemaVersion: 1, stateRoot }), stdout: { write: (line: string) => lines.push(line) } })).toBe(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ result: "ERROR", reasonCode: "action-state-unreadable" });
  });

  it("prints only a reason code for runtime config and internal errors, never error text", async () => {
    const m = await modules();
    const out: string[] = [];
    const sink = { stdout: { write: (line: string) => out.push(line) }, stderr: { write: (line: string) => out.push(line) } };
    const secret = "SECRET-TOKEN-VALUE";
    expect(m.main(["--runtime-config", "/unused/runtime.json"], { ...sink, readConfig: () => { throw new Error(`Unexpected token in "${secret}"`); } })).toBe(1);
    expect(m.main(["--runtime-config", "/unused/runtime.json"], { ...sink, readConfig: () => ({ get stateRoot() { throw new Error(secret); } }) })).toBe(1);
    expect(out.join("")).not.toContain(secret);
    expect(JSON.parse(out[0] ?? "")).toMatchObject({ result: "ERROR", reasonCode: "runtime-config-invalid" });
    expect(JSON.parse(out[1] ?? "")).toMatchObject({ result: "ERROR", reasonCode: "internal-error" });
  });
});
