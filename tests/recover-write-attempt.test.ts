import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function temp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-recovery-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function claimDir(stateRoot: string) {
  return path.join(stateRoot, "write-claims", "kyamada1928--idea-foundry", "issue-4");
}

async function seedClaim(stateRoot: string, overrides: Record<string, unknown> = {}) {
  await writeJson(path.join(claimDir(stateRoot), "claim.json"), {
    schemaVersion: 1,
    runId: "attempt-1",
    pid: 123,
    createdAt: "2026-07-30T00:00:00.000Z",
    repositoryOwner: "kyamada1928",
    repositoryName: "idea-foundry",
    issueNumber: 4,
    state: "implemented",
    reasonCode: "implemented-pending-commit",
    baseCommitSha: "a".repeat(40),
    codexExitCode: 0,
    changeSetDigest: "b".repeat(64),
    changedFileCount: 1,
    addedLines: 2,
    deletedLines: 0,
    repairState: "repairing",
    repairAttemptCount: 1,
    lastFailedCommandId: "verify",
    verificationCheckpoint: "failed",
    ...overrides,
  });
}

function issue(labels = ["agent:implementing"]) {
  return { number: 4, state: "OPEN", labels, isPullRequest: false };
}

describe("trusted write attempt recovery", () => {
  it("archives a retryable unsafe attempt, returns the issue to analyzed, and generates a fresh approval card", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runTrustedWriteAttemptRecovery } = await import("../scripts/write-recovery/recover.mjs");
    const stateRoot = await temp("state");
    const lockRoot = await temp("locks");
    await seedClaim(stateRoot);
    const worktreePath = path.join(await temp("worktrees"), "old");
    await fs.mkdir(worktreePath, { recursive: true });
    await fs.writeFile(path.join(worktreePath, "pytest.py"), "unsafe shim\n");
    const transitions: Array<{ remove: string; add: string }> = [];
    let sent = 0;

    const result = await runTrustedWriteAttemptRecovery({
      repoKey: "idea-foundry",
      issueNumber: 4,
      reasonCode: "verification-environment-missing",
      env: { AGENT_KIT_STATE_ROOT: stateRoot, AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot },
      now: () => new Date("2026-07-30T01:00:00.000Z"),
      context: {
        repoPath: "/repo/idea-foundry",
        githubRepo: "kyamada1928/idea-foundry",
        fleetState: "ACTIVE",
        authorized: true,
        issue: issue(),
        readOnlyClaim: { state: "analyzed", runId: "read-1", approvalContextDigest: "c".repeat(64) },
        oldWorktreePath: worktreePath,
        activeExecution: false,
      },
      transitionLabels: async (patch: { remove: string; add: string }) => {
        transitions.push(patch);
      },
      sendTelegram: async (_message: string, options: { presentation?: { blocks?: Array<{ buttons?: Array<{ value?: string }> }> } }) => {
        sent += 1;
        const values = options.presentation?.blocks?.flatMap((block) => block.buttons ?? []).map((button) => button.value).filter(Boolean) ?? [];
        expect(values.every((value) => /^ak:[A-Za-z0-9_-]+$/.test(String(value)))).toBe(true);
        expect(values.join("\n")).not.toMatch(/idea-foundry|issue-?4|approve|decline/);
        return { provider: "telegram", messageId: "retry-card" };
      },
    });

    expect(result).toMatchObject({
      result: "recovered",
      oldAttemptState: "superseded",
      issueState: "agent:analyzed",
      oldWorktreePreservation: "PRESERVE_UNSAFE_REPAIR",
      approvalGenerated: true,
      approvalDelivered: true,
    });
    expect(transitions).toMatchObject([{ remove: "agent:implementing", add: "agent:analyzed" }]);
    expect(sent).toBe(1);
    await expect(fs.stat(path.join(claimDir(stateRoot), "claim.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const archived = path.join(stateRoot, "write-claims-superseded", "kyamada1928--idea-foundry", "issue-4", "attempt-1", "claim.json");
    expect(JSON.parse(await fs.readFile(archived, "utf8"))).toMatchObject({
      state: "superseded",
      reasonCode: "verification-environment-missing",
      supersededAt: "2026-07-30T01:00:00.000Z",
      oldWorktreePreservation: "PRESERVE_UNSAFE_REPAIR",
    });
    expect(await fs.readFile(path.join(worktreePath, "pytest.py"), "utf8")).toBe("unsafe shim\n");
  });

  it("is idempotent after the old claim has already been archived", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runTrustedWriteAttemptRecovery } = await import("../scripts/write-recovery/recover.mjs");
    const stateRoot = await temp("state-idem");
    const lockRoot = await temp("locks-idem");
    await seedClaim(stateRoot);
    const base = {
      repoKey: "idea-foundry",
      issueNumber: 4,
      reasonCode: "verification-environment-missing",
      env: { AGENT_KIT_STATE_ROOT: stateRoot, AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot },
      context: {
        repoPath: "/repo/idea-foundry",
        githubRepo: "kyamada1928/idea-foundry",
        fleetState: "ACTIVE",
        authorized: true,
        issue: issue(),
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        oldWorktreePath: "/old",
        activeExecution: false,
      },
      transitionLabels: async () => {},
      sendTelegram: async () => ({ provider: "telegram", messageId: "retry-card" }),
    };
    await runTrustedWriteAttemptRecovery(base);
    const second = await runTrustedWriteAttemptRecovery({ ...base, context: { ...base.context, issue: issue(["agent:analyzed"]) } });
    expect(second).toMatchObject({ result: "already-recovered", approvalDelivered: true });
  });

  it("recovers a blocked generated verification environment symlink false positive without reusing the worktree", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runTrustedWriteAttemptRecovery } = await import("../scripts/write-recovery/recover.mjs");
    const stateRoot = await temp("state-generated-env");
    const lockRoot = await temp("locks-generated-env");
    await seedClaim(stateRoot, {
      state: "blocked",
      reasonCode: "symlink-escape-detected",
    });
    const worktreePath = path.join(await temp("worktrees-generated-env"), "old");
    await fs.mkdir(path.join(worktreePath, ".venv", "bin"), { recursive: true });
    await fs.writeFile(
      path.join(worktreePath, ".agent-kit.yml"),
      [
        "project:",
        "  type: python",
        "verificationEnvironment:",
        "  python:",
        "    type: venv",
        "    requirements: requirements-dev.txt",
        "verificationCommands:",
        "  - id: verify",
        "    argv:",
        "      - ./verify.sh",
        "",
      ].join("\n"),
    );
    await fs.symlink("/usr/bin/python3", path.join(worktreePath, ".venv", "bin", "python"));
    await fs.writeFile(path.join(worktreePath, "README.md"), "unsafe attempt evidence\n");
    let sent = 0;

    const result = await runTrustedWriteAttemptRecovery({
      repoKey: "idea-foundry",
      issueNumber: 4,
      reasonCode: "trusted-generated-environment-inspection-failed",
      env: { AGENT_KIT_STATE_ROOT: stateRoot, AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot },
      now: () => new Date("2026-07-30T02:00:00.000Z"),
      context: {
        repoPath: "/repo/idea-foundry",
        githubRepo: "kyamada1928/idea-foundry",
        fleetState: "ACTIVE",
        authorized: true,
        issue: issue(["agent:blocked"]),
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        oldWorktreePath: worktreePath,
        activeExecution: false,
      },
      transitionLabels: async () => {},
      sendTelegram: async () => {
        sent += 1;
        return { provider: "telegram", messageId: "retry-card" };
      },
    });

    expect(result).toMatchObject({
      result: "recovered",
      oldAttemptState: "superseded",
      issueState: "agent:analyzed",
      approvalGenerated: true,
      approvalDelivered: true,
    });
    expect(sent).toBe(1);
    expect(await fs.readFile(path.join(worktreePath, "README.md"), "utf8")).toBe("unsafe attempt evidence\n");
    const archived = path.join(stateRoot, "write-claims-superseded", "kyamada1928--idea-foundry", "issue-4", "attempt-1", "claim.json");
    expect(JSON.parse(await fs.readFile(archived, "utf8"))).toMatchObject({
      state: "superseded",
      reasonCode: "trusted-generated-environment-inspection-failed",
    });
  });

  it("fails closed for successful, active, policy, unauthorized, or blocked Fleet states", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runTrustedWriteAttemptRecovery } = await import("../scripts/write-recovery/recover.mjs");
    const stateRoot = await temp("state-blocked");
    const lockRoot = await temp("locks-blocked");
    await seedClaim(stateRoot, { state: "committed", commitSha: "d".repeat(40), branchName: "agent/issue-4-implementation" });
    const base = {
      repoKey: "idea-foundry",
      issueNumber: 4,
      reasonCode: "verification-environment-missing",
      env: { AGENT_KIT_STATE_ROOT: stateRoot, AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot },
      context: {
        repoPath: "/repo/idea-foundry",
        githubRepo: "kyamada1928/idea-foundry",
        fleetState: "ACTIVE",
        authorized: true,
        issue: issue(),
        readOnlyClaim: { state: "analyzed", runId: "read-1" },
        oldWorktreePath: "/old",
        activeExecution: false,
      },
      transitionLabels: async () => {},
      sendTelegram: async () => ({ provider: "telegram", messageId: "retry-card" }),
    };
    await expect(runTrustedWriteAttemptRecovery(base)).resolves.toMatchObject({ result: "blocked", reasonCode: "successful-attempt-not-recoverable" });
    await fs.rm(path.join(stateRoot, "write-claims"), { recursive: true, force: true });
    await seedClaim(stateRoot);
    await expect(runTrustedWriteAttemptRecovery({ ...base, reasonCode: "protected-path-changed" })).resolves.toMatchObject({ result: "blocked", reasonCode: "recovery-reason-not-allowed" });
    await expect(runTrustedWriteAttemptRecovery({ ...base, context: { ...base.context, activeExecution: true } })).resolves.toMatchObject({ result: "blocked", reasonCode: "active-execution-present" });
    await expect(runTrustedWriteAttemptRecovery({ ...base, context: { ...base.context, authorized: false } })).resolves.toMatchObject({ result: "blocked", reasonCode: "repository-not-authorized" });
    await expect(runTrustedWriteAttemptRecovery({ ...base, context: { ...base.context, fleetState: "BLOCKED" } })).resolves.toMatchObject({ result: "blocked", reasonCode: "fleet-repository-not-active" });
  });
});
