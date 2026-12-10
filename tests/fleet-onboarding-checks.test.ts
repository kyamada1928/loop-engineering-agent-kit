import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function importChecks() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-onboarding/checks.mjs");
}

async function importCli() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-auto-onboarding.mjs");
}

async function importAuto() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-auto-onboarding/auto.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-checks-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(repoPath: string, identity: string, branch = "main"): Promise<void> {
  await fs.mkdir(repoPath, { recursive: true });
  execFileSync("git", ["init", "--initial-branch", branch], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/${identity}.git`], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["symbolic-ref", `refs/remotes/origin/HEAD`, `refs/remotes/origin/${branch}`], {
    cwd: repoPath,
    stdio: "ignore",
  });
}

async function writeConfig(repoPath: string, isolatedParity = "off"): Promise<void> {
  await fs.writeFile(path.join(repoPath, "AGENTS.md"), "# Agents\n");
  await fs.writeFile(
    path.join(repoPath, ".agent-kit.yml"),
    [
      "schemaVersion: 1",
      "agentKitVersion: 0.2.1",
      "project:",
      "  type: nodejs",
      "permissions:",
      "  protectedPaths:",
      "    - .env*",
      "verificationCommands:",
      "  - id: test",
      "    argv:",
      "      - npm",
      "      - test",
      "qualityGate:",
      `  isolatedParity: ${isolatedParity}`,
      "",
    ].join("\n"),
  );
}

function repository(repoPath: string) {
  return {
    repoKey: "readyrepo",
    owner: "kyamada1928",
    repo: "ReadyRepo",
    identity: "kyamada1928/ReadyRepo",
    local: { path: repoPath, realPath: repoPath },
    defaultBranch: "main",
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("fleet onboarding trusted doctor adapter", () => {
  it("returns normalized PASS/WARN as ok and FAIL/timeout/error as not ok without raw output", async () => {
    const { runDoctorForFleetOnboarding } = await importChecks();
    const repoPath = path.join(await makeTempDir("doctor"), "ReadyRepo");
    await initRepo(repoPath, "kyamada1928/ReadyRepo");
    const repo = repository(repoPath);

    await expect(
      runDoctorForFleetOnboarding(repo, null, {
        runDoctor: async ({ repoPath: cwd }: { repoPath: string }) => {
          expect(cwd).toBe(repoPath);
          return { result: "PASS", passCount: 3, warningCount: 0, failureCount: 0, findings: [{ details: "secret-token" }] };
        },
      }),
    ).resolves.toEqual({ ok: true });

    await expect(
      runDoctorForFleetOnboarding(repo, null, {
        runDoctor: async () => ({ result: "WARN", passCount: 2, warningCount: 1, failureCount: 0 }),
      }),
    ).resolves.toEqual({ ok: true });

    await expect(
      runDoctorForFleetOnboarding(repo, null, {
        runDoctor: async () => ({ result: "FAIL", passCount: 0, warningCount: 0, failureCount: 1, stdout: "raw-doctor-output" }),
      }),
    ).resolves.toEqual({ ok: false });

    await expect(
      runDoctorForFleetOnboarding(repo, null, {
        runDoctor: async () => {
          throw new Error("ETIMEDOUT");
        },
      }),
    ).resolves.toEqual({ ok: false });

    const failed = await runDoctorForFleetOnboarding(repo, null, {
      runDoctor: async () => ({ result: "FAIL", passCount: 0, warningCount: 0, failureCount: 1, stdout: "raw-doctor-output" }),
    });
    expect(JSON.stringify(failed)).not.toContain("raw-doctor-output");
    expect(JSON.stringify(failed)).not.toContain("secret-token");
  });
});

describe("fleet onboarding trusted verification adapter", () => {
  it("runs trusted argv verification in the canonical checkout and fail-closes without storing output", async () => {
    const { runVerificationForFleetOnboarding } = await importChecks();
    const repoPath = path.join(await makeTempDir("verify"), "ReadyRepo");
    await initRepo(repoPath, "kyamada1928/ReadyRepo");
    await writeConfig(repoPath);
    const repo = repository(repoPath);
    const seen: Array<{ worktreePath: string; commands: Array<{ id: string; argv: string[] }>; shell?: boolean }> = [];

    await expect(
      runVerificationForFleetOnboarding(repo, null, {
        executableExists: () => true,
        runVerification: async (options: { worktreePath: string; commands: Array<{ id: string; argv: string[] }>; shell?: boolean }) => {
          seen.push(options);
          return [{ id: "test", exitCode: 0, passed: true, stdout: "secret-output" }];
        },
      }),
    ).resolves.toEqual({ ok: true });
    expect(seen).toEqual([
      expect.objectContaining({
        worktreePath: repoPath,
        commands: [{ id: "test", argv: ["npm", "test"] }],
      }),
    ]);
    expect(seen[0]).toBeDefined();
    expect(seen[0]?.shell).toBeUndefined();

    await expect(
      runVerificationForFleetOnboarding(repo, null, {
        executableExists: () => true,
        runVerification: async () => {
          const error = new Error("Project verification did not pass") as Error & { verificationResults?: unknown[] };
          error.verificationResults = [{ id: "test", exitCode: 1, passed: false, stdout: "secret-output" }];
          throw error;
        },
      }),
    ).resolves.toEqual({ ok: false });

    await expect(
      runVerificationForFleetOnboarding(repo, null, {
        executableExists: () => false,
        runVerification: async () => {
          throw new Error("must not run when executable is missing");
        },
      }),
    ).resolves.toEqual({ ok: false });

    await fs.writeFile(
      path.join(repoPath, ".agent-kit.yml"),
      ["schemaVersion: 1", "commands:", "  test: npm test", ""].join("\n"),
    );
    await expect(runVerificationForFleetOnboarding(repo, null, { executableExists: () => true })).resolves.toEqual({
      ok: false,
    });
  });
});

describe("fleet onboarding isolated parity adapter", () => {
  it("fail-closes when required and ignores optional/off parity failures", async () => {
    const { runIsolatedParityForFleetOnboarding } = await importChecks();
    const repoPath = path.join(await makeTempDir("parity"), "ReadyRepo");
    await initRepo(repoPath, "kyamada1928/ReadyRepo");
    await writeConfig(repoPath, "required");
    const repo = repository(repoPath);
    const env = { AGENT_KIT_WORKTREE_ROOT: path.join(path.dirname(repoPath), "worktrees") };
    let requiredCalls = 0;

    await expect(
      runIsolatedParityForFleetOnboarding(repo, { qualityGate: { isolatedParity: "required" } }, {
        env,
        execText: () => "a".repeat(40),
        runIsolatedParity: async (options: { repoPath: string; githubRepo: string; worktreeRoot: string }) => {
          requiredCalls += 1;
          expect(options.repoPath).toBe(repoPath);
          expect(options.githubRepo).toBe("kyamada1928/ReadyRepo");
          expect(options.worktreeRoot).toBe(env.AGENT_KIT_WORKTREE_ROOT);
          return { result: "pass", isolated: { verification: { lastResult: { stdout: "secret-output" } } } };
        },
      }),
    ).resolves.toEqual({ ok: true });

    await expect(
      runIsolatedParityForFleetOnboarding(repo, { qualityGate: { isolatedParity: "required" } }, {
        env,
        execText: () => "a".repeat(40),
        runIsolatedParity: async () => ({ result: "fail", reasonCode: "isolated-verification-parity-failed" }),
      }),
    ).resolves.toEqual({ ok: false });

    await expect(
      runIsolatedParityForFleetOnboarding(repo, { qualityGate: { isolatedParity: "required" } }, {
        env: {},
        execText: () => "a".repeat(40),
        runIsolatedParity: async () => {
          throw new Error("must not run without worktree root");
        },
      }),
    ).resolves.toEqual({ ok: false });

    const optional = await runIsolatedParityForFleetOnboarding(repo, { qualityGate: { isolatedParity: "optional" } }, {
      env,
      runIsolatedParity: async () => {
        throw new Error("optional parity must not run for fleet onboarding");
      },
    });
    expect(optional).toEqual({ ok: true });
    expect(requiredCalls).toBe(1);
  });
});

describe("fleet auto-onboarding CLI wiring", () => {
  it("passes trusted live checks into the cycle and keeps dry-run from executing them", async () => {
    const { main } = await importCli();
    const { createTrustedOnboardingChecks } = await importChecks();
    const { runFleetAutoOnboardingCycle } = await importAuto();
    const checks = createTrustedOnboardingChecks({
      env: { PATH: process.env.PATH ?? "" },
      dryRun: true,
      listGithubLabels: () => [],
      createGithubLabel: () => {
        throw new Error("dry-run must not create labels");
      },
    });
    expect(typeof checks.runDoctor).toBe("function");
    expect(typeof checks.runVerification).toBe("function");
    expect(typeof checks.runIsolatedParity).toBe("function");
    expect(checks.createGithubLabel).toBeUndefined();

    let received: { dryRun?: boolean; checks?: { runDoctor?: unknown; runVerification?: unknown; runIsolatedParity?: unknown } } | undefined;
    await main(["--dry-run"], {}, {
      runFleetAutoOnboardingCycle: async (options: typeof received) => {
        received = options;
        return {
          summary: { discovered: 0, eligible: 0, newEligible: 0, active: 0, blockedTotal: 0, disabled: 0 },
          results: [],
        };
      },
    });
    expect(received?.dryRun).toBe(true);
    expect(typeof received?.checks?.runDoctor).toBe("function");
    expect(typeof received?.checks?.runVerification).toBe("function");
    expect(typeof received?.checks?.runIsolatedParity).toBe("function");

    const base = await makeTempDir("dry");
    const ready = path.join(base, "ReadyRepo");
    await initRepo(ready, "kyamada1928/ReadyRepo");
    await writeConfig(ready);
    execFileSync("git", ["add", "."], { cwd: ready, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=Agent Kit Test", "-c", "user.email=agent-kit@example.invalid", "commit", "-m", "fixture"],
      { cwd: ready, stdio: "ignore" },
    );
    let doctorCalls = 0;
    let verificationCalls = 0;
    const result = await runFleetAutoOnboardingCycle({
      registry: { schemaVersion: 1, repositories: [] },
      discovery: {
        repositories: [
          {
            classification: "ELIGIBLE",
            githubOwnerRepo: "kyamada1928/ReadyRepo",
            relativePath: "ReadyRepo",
            defaultBranch: "main",
            canonicalCheckout: true,
          },
        ],
      },
      fleetRoot: base,
      dryRun: true,
      checks: {
        listGithubLabels: () => [],
        runDoctor: () => {
          doctorCalls += 1;
          return { ok: true };
        },
        runVerification: () => {
          verificationCalls += 1;
          return { ok: true };
        },
        runIsolatedParity: () => ({ ok: true }),
      },
    });
    expect(result.results[0]).toMatchObject({ action: "new", registered: false });
    expect(doctorCalls).toBe(0);
    expect(verificationCalls).toBe(0);
  });
});
