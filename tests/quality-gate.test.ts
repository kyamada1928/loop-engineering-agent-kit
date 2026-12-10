import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const repo = "kyamada1928/BookShelf";

async function temp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-quality-gate-${prefix}-`));
  tempDirs.push(dir);
  return fs.realpath(dir);
}

async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

afterEach(async () => {
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function harness(overrides: Record<string, unknown> = {}) {
  const repoPath = await temp("repo");
  await fs.mkdir(path.join(repoPath, ".git"));
  await fs.writeFile(path.join(repoPath, ".agent-kit.yml"), "qualityGate:\n  isolatedParity: required\n");
  const mapFile = path.join(await temp("map"), "repo-map.json");
  await writeJson(mapFile, { schemaVersion: 1, repositories: { bookshelf: repoPath } });
  const execText =
    (overrides.execText as ((command: string, args: string[], options?: { cwd?: string }) => string) | undefined) ??
    ((_command, args) => {
      const joined = args.join(" ");
      if (joined === "remote get-url origin") return `https://github.com/${repo}`;
      if (joined === "rev-parse HEAD") return "a".repeat(40);
      if (joined === "status --porcelain") return "";
      if (joined === "rev-parse --abbrev-ref HEAD") return "main";
      if (joined === "rev-list --left-right --count @{upstream}...HEAD") return "0\t0";
      throw new Error(`unexpected ${joined}`);
    });
  return {
    repoPath,
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH ?? "",
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: mapFile,
      AGENT_KIT_ALLOWED_REPOS: repoPath,
      AGENT_KIT_WORKTREE_ROOT: await temp("worktrees"),
    },
    execText,
    runDoctor: overrides.runDoctor ?? (() => ({ result: "PASS", passCount: 3, warningCount: 0, failureCount: 0 })),
    loadVerification: overrides.loadVerification ?? (() => [{ id: "ios-build", argv: ["xcodebuild", "-project", "App.xcodeproj", "build"] }]),
    runVerification: overrides.runVerification ?? (() => [{ id: "ios-build", exitCode: 0, passed: true, terminationKind: "exit-zero", signal: null, errorCode: null, timedOut: false, outputTruncated: false, retainedOutputBytes: 16, elapsedMs: 1 }]),
    isolatedParity: overrides.isolatedParity ?? (() => ({ result: "pass", cleanup: { cleanupResult: "removed", forceUsed: false } })),
    ...(Object.hasOwn(overrides, "loadQualityGateConfig") ? { loadQualityGateConfig: overrides.loadQualityGateConfig } : {}),
    now: () => new Date("2026-07-28T00:00:00.000Z"),
  };
}

describe("quality gate CLI", () => {
  it("accepts repo-key and optional commit only", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { parseQualityGateArgs } = await import("../scripts/quality-gate/cli.mjs");
    expect(parseQualityGateArgs(["--repo-key", "bookshelf"])).toEqual({ repoKey: "bookshelf", expectedCommitSha: null, json: false });
    expect(parseQualityGateArgs(["--repo-key", "bookshelf", "--commit", "a".repeat(40), "--json"])).toEqual({
      repoKey: "bookshelf",
      expectedCommitSha: "a".repeat(40),
      json: true,
    });
    expect(() => parseQualityGateArgs(["--repo-key", "bookshelf", "--repo-key", "x"])).toThrow("Duplicate option");
    expect(() => parseQualityGateArgs(["bookshelf"])).toThrow("Unexpected positional argument");
    expect(() => parseQualityGateArgs(["--repo-key", "../bookshelf"])).toThrow("Invalid repository key");
  });

  it("rejects arbitrary path, command, and verification steering", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { parseQualityGateArgs } = await import("../scripts/quality-gate/cli.mjs");
    for (const option of ["--path", "--cwd", "--command", "--verify", "--verification", "--shell", "--issue"]) {
      expect(() => parseQualityGateArgs(["--repo-key", "bookshelf", option, "x"])).toThrow(`Unsupported option: ${option}`);
    }
  });
});

describe("quality gate runner", () => {
  it("passes with doctor, verification, clean expected commit, and required parity", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const h = await harness();
    const result = await runQualityGate({ repoKey: "bookshelf", expectedCommitSha: "a".repeat(40), ...h });
    expect(result).toMatchObject({
      repoKey: "bookshelf",
      result: "PASS",
      expectedCommitSha: "a".repeat(40),
      actualCommitSha: "a".repeat(40),
      doctorResult: "PASS",
      verificationResult: "PASS",
      isolatedParityResult: "PASS",
      failureCount: 0,
    });
    expect(JSON.stringify(result)).not.toContain(h.repoPath);
  });

  it("continues on WARN-only doctor and reports WARN", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const h = await harness({ runDoctor: () => ({ result: "WARN", passCount: 2, warningCount: 1, failureCount: 0 }) });
    const result = await runQualityGate({ repoKey: "bookshelf", ...h });
    expect(result.result).toBe("WARN");
    expect(result.warningCount).toBeGreaterThan(0);
    expect(result.verificationResult).toBe("PASS");
  });

  it.each([
    ["doctor FAIL", { runDoctor: () => ({ result: "FAIL", passCount: 1, warningCount: 0, failureCount: 1 }) }, null, "doctor-failed"],
    ["wrong SHA", {}, "b".repeat(40), "commit-sha-mismatch"],
    ["dirty repo", { execText: (_c: string, args: string[]) => (args.join(" ") === "status --porcelain" ? " M README.md" : args.join(" ") === "rev-parse HEAD" ? "a".repeat(40) : args.join(" ") === "remote get-url origin" ? `https://github.com/${repo}` : "main") }, null, "repo-dirty"],
    ["verification fail", { runVerification: () => { const e = new Error("fail") as Error & { reasonCode?: string; verificationResults?: unknown[] }; e.reasonCode = "verification-failed"; e.verificationResults = [{ id: "verify", exitCode: 1, passed: false, terminationKind: "exit-nonzero" }]; throw e; } }, null, "verification-failed"],
    ["required parity fail", { isolatedParity: () => ({ result: "fail", reasonCode: "isolated-verification-parity-failed", cleanup: { cleanupResult: "removed", forceUsed: false } }) }, null, "isolated-verification-parity-failed"],
  ])("fails on %s", async (_name, override, expectedCommitSha, reasonCode) => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const h = await harness(override);
    const result = await runQualityGate({ repoKey: "bookshelf", ...(expectedCommitSha ? { expectedCommitSha } : {}), ...h });
    expect(result.result).toBe("FAIL");
    expect(result.reasonCode).toBe(reasonCode);
  });

  it("does not invent an iOS test command when verification config only has build", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const seen: string[] = [];
    const h = await harness({
      loadVerification: () => [{ id: "ios-build", argv: ["xcodebuild", "-project", "App.xcodeproj", "build"] }],
      runVerification: (_input: { commands: { id: string }[] }) => {
        seen.push(..._input.commands.map((command) => command.id));
        return [{ id: "ios-build", exitCode: 0, passed: true, terminationKind: "exit-zero" }];
      },
    });
    const result = await runQualityGate({ repoKey: "bookshelf", ...h });
    expect(result.result).toBe("PASS");
    expect(seen).toEqual(["ios-build"]);
  });

  it("allows a clean expected commit before the implementation branch has an upstream", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const h = await harness({
      execText: (_command: string, args: string[]) => {
        const joined = args.join(" ");
        if (joined === "remote get-url origin") return `https://github.com/${repo}`;
        if (joined === "rev-parse HEAD") return "a".repeat(40);
        if (joined === "status --porcelain") return "";
        if (joined === "rev-list --left-right --count @{upstream}...HEAD") throw new Error("no upstream");
        throw new Error(`unexpected ${joined}`);
      },
    });
    const result = await runQualityGate({ repoKey: "bookshelf", expectedCommitSha: "a".repeat(40), ...h });
    expect(result.result).toBe("WARN");
    expect(result.reasonCode).toBeNull();
    expect(result.warningCount).toBe(1);
  });

  it("uses a trusted managed worktree target when canonical HEAD differs", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const managedWorktree = await temp("managed-worktree");
    await fs.writeFile(path.join(managedWorktree, ".agent-kit.yml"), "qualityGate:\n  isolatedParity: off\n");
    const h = await harness({
      execText: (_command: string, args: string[], options?: { cwd?: string }) => {
        const joined = args.join(" ");
        if (joined === "remote get-url origin") return `https://github.com/${repo}`;
        if (joined === "rev-parse HEAD") return options?.cwd === managedWorktree ? "c".repeat(40) : "d".repeat(40);
        if (joined === "status --porcelain") return "";
        if (joined === "rev-list --left-right --count @{upstream}...HEAD") return "0\t0";
        throw new Error(`unexpected ${joined}`);
      },
    });
    const result = await runQualityGate({
      repoKey: "bookshelf",
      expectedCommitSha: "c".repeat(40),
      trustedTarget: { repoPath: managedWorktree, githubRepo: repo, commitSha: "c".repeat(40) },
      ...h,
    });
    expect(result.result).toBe("PASS");
    expect(result.actualCommitSha).toBe("c".repeat(40));
  });

  it("does not fall back to canonical checkout when trusted target SHA mismatches", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const h = await harness();
    const result = await runQualityGate({
      repoKey: "bookshelf",
      expectedCommitSha: "a".repeat(40),
      trustedTarget: { repoPath: "/trusted/managed-worktree", githubRepo: repo, commitSha: "b".repeat(40) },
      ...h,
    });
    expect(result.result).toBe("FAIL");
    expect(result.reasonCode).toBe("quality-gate-target-sha-mismatch");
  });

  it("treats optional parity failure as WARN", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runQualityGate } = await import("../scripts/quality-gate/run.mjs");
    const h = await harness({
      loadQualityGateConfig: () => ({ isolatedParity: "optional" }),
      isolatedParity: () => ({ result: "fail", reasonCode: "isolated-verification-parity-failed", cleanup: { cleanupResult: "removed", forceUsed: false } }),
    });
    const result = await runQualityGate({ repoKey: "bookshelf", ...h });
    expect(result.result).toBe("WARN");
    expect(result.isolatedParityResult).toBe("WARN");
  });
});
