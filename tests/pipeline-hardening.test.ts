import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const repo = "kyamada1928/BookShelf";
const issueNumber = 14;

async function temp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-hardening-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function git(args: string[], cwd: string) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// Tests must never reach the live OpenClaw gateway / Telegram, even with NODE_ENV=test: HOME is a
// temp dir (no ~/.openclaw config, no gh credentials) and AGENT_KIT_OPENCLAW_BIN is a sentinel
// that records any invocation and fails.
async function openClawIsolation(prefix: string) {
  const home = await temp(`${prefix}-home`);
  const sentinelDir = await temp(`${prefix}-openclaw-sentinel`);
  const callsFile = path.join(sentinelDir, "calls.log");
  const bin = path.join(sentinelDir, "openclaw-sentinel");
  await fs.writeFile(bin, `#!/bin/sh\necho "$*" >> '${callsFile}'\nexit 1\n`);
  await fs.chmod(bin, 0o755);
  return {
    env: { HOME: home, OPENCLAW_CONFIG: path.join(home, "openclaw-config-absent.json"), AGENT_KIT_OPENCLAW_BIN: bin },
    calls: async () => (await fs.readFile(callsFile, "utf8").catch(() => "")).split("\n").filter(Boolean),
  };
}

async function repairHandoffFixture(options: { protectedRepair?: boolean } = {}) {
  const repoPath = await temp("repair-repo");
  const stateRoot = await temp("repair-state");
  const worktreeRoot = await temp("repair-worktrees");
  const mapFile = path.join(await temp("repair-map"), "repo-map.json");
  const runId = "run-repair-drift";
  git(["init", "--initial-branch=main"], repoPath);
  git(["config", "user.email", "agent@example.invalid"], repoPath);
  git(["config", "user.name", "Agent Kit Test"], repoPath);
  await fs.writeFile(path.join(repoPath, "AGENTS.md"), "# Agent Instructions\n");
  await fs.writeFile(
    path.join(repoPath, ".agent-kit.yml"),
    options.protectedRepair
      ? "schemaVersion: 1\npermissions:\n  protectedPaths:\n    - docs/protected/**\n"
      : "schemaVersion: 1\n",
  );
  await fs.mkdir(path.join(repoPath, "src"));
  await fs.writeFile(path.join(repoPath, "src/app.ts"), "export const app = 1;\n");
  if (options.protectedRepair) {
    await fs.mkdir(path.join(repoPath, "docs", "protected"), { recursive: true });
    await fs.writeFile(path.join(repoPath, "docs", "protected", "policy.md"), "protected\n");
  }
  git(["add", "."], repoPath);
  git(["commit", "-m", "initial"], repoPath);
  git(["remote", "add", "origin", "https://github.com/kyamada1928/BookShelf.git"], repoPath);
  const baseSha = git(["rev-parse", "HEAD"], repoPath);

  const worktreePath = path.join(worktreeRoot, "kyamada1928--BookShelf", "write", `issue-${issueNumber}`, runId);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  git(["worktree", "add", "--detach", worktreePath, baseSha], repoPath);
  await fs.appendFile(path.join(worktreePath, "src/app.ts"), "export const implementation = 2;\n");

  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  const { computeChangeSetDigest } = await import("../scripts/write-runner/digest.mjs");
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  const { loadProjectProtectedPaths } = await import("../scripts/write-runner/protected-paths.mjs");
  const preInspection = inspectWorkspaceChanges({
    worktreePath,
    projectProtectedPaths: loadProjectProtectedPaths(worktreePath),
  }) as { entries: unknown[]; changedFileCount: number; addedLines: number; deletedLines: number };
  const preRepairDigest = computeChangeSetDigest(preInspection.entries) as string;

  const claimPath = path.join(stateRoot, "write-claims", "kyamada1928--BookShelf", `issue-${issueNumber}`, "claim.json");
  await writeJson(claimPath, {
    schemaVersion: 1,
    runId,
    pid: 4242,
    createdAt: "2026-08-02T00:00:00.000Z",
    updatedAt: "2026-08-02T00:01:00.000Z",
    repositoryOwner: "kyamada1928",
    repositoryName: "BookShelf",
    issueNumber,
    state: "implemented",
    executionStage: "implementation-completed",
    reasonCode: "implemented-pending-commit",
    baseCommitSha: baseSha,
    codexExitCode: 0,
    changeSetDigest: preRepairDigest,
    changedFileCount: preInspection.changedFileCount,
    addedLines: preInspection.addedLines,
    deletedLines: preInspection.deletedLines,
    repairAttemptCount: 1,
    repairState: "repairing",
    verificationCheckpoint: "failed",
    preRepairDiffDigest: preRepairDigest,
  });

  if (options.protectedRepair) {
    await fs.appendFile(path.join(worktreePath, "docs", "protected", "policy.md"), "repair must not touch this\n");
  } else {
    await fs.appendFile(path.join(worktreePath, "src/app.ts"), "export const repaired = 3;\n");
  }
  let postRepairDigest: string | null = null;
  if (!options.protectedRepair) {
    const postInspection = inspectWorkspaceChanges({
      worktreePath,
      projectProtectedPaths: loadProjectProtectedPaths(worktreePath),
    }) as { entries: unknown[]; changedFileCount: number; addedLines: number; deletedLines: number };
    postRepairDigest = computeChangeSetDigest(postInspection.entries) as string;
  }

  await writeJson(mapFile, { schemaVersion: 1, repositories: { bookshelf: repoPath } });
  const isolation = await openClawIsolation("repair");
  const env = {
    NODE_ENV: "test",
    PATH: process.env.PATH ?? "",
    ...isolation.env,
    AGENT_KIT_OPENCLAW_REPO_MAP_FILE: mapFile,
    AGENT_KIT_ALLOWED_REPOS: repoPath,
    AGENT_KIT_STATE_ROOT: stateRoot,
    AGENT_KIT_WORKTREE_ROOT: worktreeRoot,
    AGENT_KIT_LOCK_ROOT_FOR_TEST: await temp("repair-locks"),
  };
  return { env, repoPath, runId, worktreePath, postRepairDigest, preRepairDigest, claimPath, openClawCalls: isolation.calls };
}

afterEach(async () => {
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("pipeline readiness", () => {
  async function harness(overrides: Record<string, unknown> = {}) {
    const repoPath = await temp("repo");
    await fs.mkdir(path.join(repoPath, ".git"));
    await fs.writeFile(path.join(repoPath, ".agent-kit.yml"), "verificationCommands:\n  - id: verify\n    argv: [npm, run, verify]\n");
    const stateRoot = await temp("state");
    const mapFile = path.join(await temp("map"), "repo-map.json");
    await writeJson(mapFile, { schemaVersion: 1, repositories: { bookshelf: repoPath } });
    const labels = ["agent:write-approved", "agent:implementing", "agent:blocked", "agent:failed", "agent:pr-open"];
    const execText = (_command: string, args: string[]) => {
      const joined = args.join(" ");
      if (joined === "remote get-url origin") return `https://github.com/${repo}`;
      if (joined === "api user --jq .login") return "kyamada1928";
      if (joined.startsWith("repo view")) return JSON.stringify({ nameWithOwner: repo, viewerPermission: "ADMIN" });
      if (joined === `api repos/${repo} --jq .permissions`) return JSON.stringify({ push: true });
      if (joined === `api repos/${repo}/labels?per_page=100 --paginate`) return JSON.stringify(labels.map((name) => ({ name })));
      if (args[0] === "for-each-ref") return "";
      if (joined.includes(`repos/${repo}/branches/`)) throw new Error("Not Found");
      if (joined.includes(`repos/${repo}/pulls?`)) return "[]";
      throw new Error(`unexpected ${joined}`);
    };
    return {
      repoPath,
      stateRoot,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH ?? "",
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: mapFile,
        AGENT_KIT_ALLOWED_REPOS: repoPath,
        AGENT_KIT_STATE_ROOT: stateRoot,
        AGENT_KIT_WORKTREE_ROOT: await temp("worktrees"),
        AGENT_KIT_LOCK_ROOT_FOR_TEST: await temp("locks-default"),
        ...(overrides.env as Record<string, string> | undefined),
      },
      execText: overrides.execText ?? execText,
      gitPreflight:
        (overrides.gitPreflight as (() => Record<string, unknown>) | undefined) ??
        (() => ({ originUrl: `https://github.com/${repo}`, currentBranch: "main", defaultBranch: "main", ahead: 0, behind: 0, sourceCommit: "1".repeat(40) })),
      loadVerification: overrides.loadVerification ?? (() => [{ id: "verify", argv: ["npm", "run", "verify"] }]),
      runVerification: overrides.runVerification ?? (() => [{ id: "verify", exitCode: 0, passed: true }]),
      ...(Object.hasOwn(overrides, "executableExists") ? { executableExists: overrides.executableExists } : {}),
      lockAvailable: overrides.lockAvailable ?? (() => true),
    };
  }

  async function writeExecutable(file: string, source = "#!/bin/sh\nexit 0\n") {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, source);
    await fs.chmod(file, 0o755);
  }

  it("parses isolated parity as an opt-in readiness flag", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { parseReadinessArgs } = await import("../scripts/pipeline-readiness/cli.mjs");
    expect(parseReadinessArgs(["--repo-key", "bookshelf", "--json", "--isolated-parity"])).toEqual({
      repoKey: "bookshelf",
      json: true,
      requireIsolatedParity: true,
    });
  });

  it("reports not-ready without mutating issue or claim when git identity is missing", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const h = await harness({ gitIdentity: () => ({ ok: false, reasonCode: "git-identity-missing" }) });
    const result = await evaluateReadiness({ repoKey: "bookshelf", ...h, gitIdentity: () => ({ ok: false, reasonCode: "git-identity-missing" }) });
    expect(result.result).toBe("not-ready");
    expect(result.reasonCode).toBe("git-identity-missing");
    expect(result.mutated).toBe(false);
  });

  it.each([
    [
      "GitHub auth failure",
      {
        execText: (_c: string, args: string[]) => {
          if (args.join(" ") === "remote get-url origin") return `https://github.com/${repo}`;
          throw new Error("auth");
        },
      },
      "github-auth-failed",
    ],
    ["repo dirty", { gitPreflight: () => { throw new Error("Git working tree is not clean"); } }, "repo-dirty"],
    ["behind/ahead", { gitPreflight: () => { throw new Error("Git branch is ahead 1 and behind 0"); } }, "origin-not-synced"],
    ["labels missing", { execText: (_c: string, args: string[]) => (args.join(" ") === "remote get-url origin" ? `https://github.com/${repo}` : args.join(" ").startsWith("repo view") ? JSON.stringify({ nameWithOwner: repo, viewerPermission: "ADMIN" }) : args.join(" ") === "api user --jq .login" ? "me" : args.join(" ") === `api repos/${repo} --jq .permissions` ? JSON.stringify({ push: true }) : "[]") }, "write-label-configuration-incomplete"],
    ["verification config missing", { loadVerification: () => { const e = new Error("missing"); (e as Error & { reasonCode?: string }).reasonCode = "verification-command-missing"; throw e; } }, "verification-command-missing"],
    ["executable missing", { executableExists: () => false }, "toolchain-executable-missing"],
    [
      "baseline verification FAIL",
      {
        runVerification: () => {
          const e = new Error("fail") as Error & { reasonCode?: string; verificationResults?: unknown };
          e.reasonCode = "verification-failed";
          e.verificationResults = [{ id: "verify", exitCode: 1, passed: false }];
          throw e;
        },
      },
      "verification-baseline-failed",
    ],
  ])("%s", async (_name, override, reasonCode) => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const h = await harness(override);
    const result = await evaluateReadiness({ repoKey: "bookshelf", ...h });
    expect(result.result).toBe("not-ready");
    expect(result.reasonCode).toBe(reasonCode);
    expect(result.mutated).toBe(false);
  });

  it("executes baseline verification on clean canonical main and returns safe metadata", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const h = await harness();
    const result = await evaluateReadiness({ repoKey: "bookshelf", ...h });
    expect(result).toMatchObject({ result: "ready", verificationBaseline: { verificationCommandId: "verify", exitCode: 0, result: "pass" } });
    expect(JSON.stringify(result)).not.toContain(h.repoPath);
  });

  it("keeps NEW_WRITE blocked when the implementation branch already exists", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const branchName = `agent/issue-${issueNumber}-implementation`;
    const h = await harness({
      execText: (_command: string, args: string[]) => {
        const joined = args.join(" ");
        if (joined === "remote get-url origin") return `https://github.com/${repo}`;
        if (joined === "api user --jq .login") return "kyamada1928";
        if (joined.startsWith("repo view")) return JSON.stringify({ nameWithOwner: repo, viewerPermission: "ADMIN" });
        if (joined === `api repos/${repo} --jq .permissions`) return JSON.stringify({ push: true });
        if (joined === `api repos/${repo}/labels?per_page=100 --paginate`) return JSON.stringify(["agent:write-approved", "agent:implementing", "agent:blocked", "agent:failed", "agent:pr-open"].map((name) => ({ name })));
        if (args[0] === "for-each-ref" && args[2] === `refs/heads/${branchName}`) return `refs/heads/${branchName}`;
        if (args[0] === "for-each-ref") return "";
        if (joined.includes(`repos/${repo}/branches/`)) throw new Error("Not Found");
        if (joined.includes(`repos/${repo}/pulls?`)) return "[]";
        throw new Error(`unexpected ${joined}`);
      },
    });

    const result = await evaluateReadiness({ repoKey: "bookshelf", issueNumber, ...h });

    expect(result).toMatchObject({ result: "not-ready", reasonCode: "implementation-branch-or-pr-exists" });
  });

  it("allows a trusted committed attempt to continue when the existing branch matches the claim commit", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const branchName = `agent/issue-${issueNumber}-implementation`;
    const commitSha = "a".repeat(40);
    const h = await harness({
      execText: (_command: string, args: string[]) => {
        const joined = args.join(" ");
        if (joined === "remote get-url origin") return `https://github.com/${repo}`;
        if (joined === "api user --jq .login") return "kyamada1928";
        if (joined.startsWith("repo view")) return JSON.stringify({ nameWithOwner: repo, viewerPermission: "ADMIN" });
        if (joined === `api repos/${repo} --jq .permissions`) return JSON.stringify({ push: true });
        if (joined === `api repos/${repo}/labels?per_page=100 --paginate`) return JSON.stringify(["agent:write-approved", "agent:implementing", "agent:blocked", "agent:failed", "agent:pr-open"].map((name) => ({ name })));
        if (args[0] === "for-each-ref" && args[2] === `refs/heads/${branchName}`) return `refs/heads/${branchName}`;
        if (args[0] === "for-each-ref") return "";
        if (args[0] === "rev-parse" && args[1] === `refs/heads/${branchName}`) return commitSha;
        if (joined.includes(`repos/${repo}/branches/`)) throw new Error("Not Found");
        if (joined.includes(`repos/${repo}/pulls?`)) return "[]";
        throw new Error(`unexpected ${joined}`);
      },
    });
    await writeJson(path.join(h.stateRoot, "write-claims", "kyamada1928--BookShelf", `issue-${issueNumber}`, "claim.json"), {
      schemaVersion: 1,
      runId: "run-14",
      pid: 12345,
      createdAt: "2026-07-30T16:04:17.672Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber,
      state: "committed",
      branchName,
      commitSha,
      baseCommitSha: "1".repeat(40),
      codexExitCode: 0,
      changeSetDigest: "2".repeat(64),
      executionStage: "implementation-completed",
    });

    const result = await evaluateReadiness({ repoKey: "bookshelf", issueNumber, resumeRunId: "run-14", ...h });

    expect(result).toMatchObject({ result: "ready", ready: true });
  });

  it("blocks post-commit continuation when the existing branch points at a different commit", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const branchName = `agent/issue-${issueNumber}-implementation`;
    const commitSha = "a".repeat(40);
    const h = await harness({
      execText: (_command: string, args: string[]) => {
        const joined = args.join(" ");
        if (joined === "remote get-url origin") return `https://github.com/${repo}`;
        if (joined === "api user --jq .login") return "kyamada1928";
        if (joined.startsWith("repo view")) return JSON.stringify({ nameWithOwner: repo, viewerPermission: "ADMIN" });
        if (joined === `api repos/${repo} --jq .permissions`) return JSON.stringify({ push: true });
        if (joined === `api repos/${repo}/labels?per_page=100 --paginate`) return JSON.stringify(["agent:write-approved", "agent:implementing", "agent:blocked", "agent:failed", "agent:pr-open"].map((name) => ({ name })));
        if (args[0] === "for-each-ref" && args[2] === `refs/heads/${branchName}`) return `refs/heads/${branchName}`;
        if (args[0] === "for-each-ref") return "";
        if (args[0] === "rev-parse" && args[1] === `refs/heads/${branchName}`) return "b".repeat(40);
        if (joined.includes(`repos/${repo}/branches/`)) throw new Error("Not Found");
        if (joined.includes(`repos/${repo}/pulls?`)) return "[]";
        throw new Error(`unexpected ${joined}`);
      },
    });
    await writeJson(path.join(h.stateRoot, "write-claims", "kyamada1928--BookShelf", `issue-${issueNumber}`, "claim.json"), {
      schemaVersion: 1,
      runId: "run-14",
      pid: 12345,
      createdAt: "2026-07-30T16:04:17.672Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber,
      state: "committed",
      branchName,
      commitSha,
      baseCommitSha: "1".repeat(40),
      codexExitCode: 0,
      changeSetDigest: "2".repeat(64),
      executionStage: "implementation-completed",
    });

    const result = await evaluateReadiness({ repoKey: "bookshelf", issueNumber, resumeRunId: "run-14", ...h });

    expect(result).toMatchObject({ result: "not-ready", reasonCode: "post-commit-branch-commit-mismatch" });
  });

  it("allows readiness to pass a same-attempt stale lock to the write runner during SAFE_RESUME", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const lockRoot = await temp("locks");
    const h = await harness({ env: { AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot } });
    await writeJson(path.join(h.stateRoot, "write-claims", "kyamada1928--BookShelf", `issue-${issueNumber}`, "claim.json"), {
      schemaVersion: 1,
      runId: "run-14",
      pid: 999999,
      createdAt: "2026-07-30T16:04:17.672Z",
      updatedAt: "2026-07-30T16:04:18.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber,
      state: "implementing",
    });
    await writeJson(path.join(lockRoot, "locks", "codex-global.lock", "metadata.json"), {
      schemaVersion: 1,
      pid: 999999,
      startedAt: "2026-07-30T16:04:21.562Z",
      action: "issue-workspace-write",
      githubRepo: repo,
      issueNumber,
    });

    const result = await evaluateReadiness({ repoKey: "bookshelf", issueNumber, resumeRunId: "run-14", ...h });

    expect(result).toMatchObject({ result: "ready", ready: true });
  });

  it("keeps readiness blocked for stale locks that belong to another attempt", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const lockRoot = await temp("locks-other");
    const h = await harness({ env: { AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot } });
    await writeJson(path.join(h.stateRoot, "write-claims", "kyamada1928--BookShelf", `issue-${issueNumber}`, "claim.json"), {
      schemaVersion: 1,
      runId: "run-14",
      pid: 999999,
      createdAt: "2026-07-30T16:04:17.672Z",
      updatedAt: "2026-07-30T16:04:18.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber,
      state: "implementing",
    });
    await writeJson(path.join(lockRoot, "locks", "codex-global.lock", "metadata.json"), {
      schemaVersion: 1,
      pid: 999999,
      startedAt: "2026-07-30T16:04:21.562Z",
      action: "issue-workspace-write",
      githubRepo: "kyamada1928/Other",
      issueNumber,
    });

    const result = await evaluateReadiness({ repoKey: "bookshelf", issueNumber, resumeRunId: "run-14", ...h });

    expect(result).toMatchObject({ result: "not-ready", reasonCode: "global-execution-lock-conflict" });
  });

  it("can require isolated verification parity after canonical baseline passes", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const h = await harness();
    const result = await evaluateReadiness({
      repoKey: "bookshelf",
      ...h,
      isolatedParity: ({ sourceCommit, commands }: { sourceCommit: string; commands: { id: string; argv: string[] }[] }) => ({
        result: "pass",
        canonical: { head: sourceCommit, verification: { passed: true } },
        isolated: { head: sourceCommit, verification: { passed: true } },
        argvMatched: JSON.stringify(commands) === JSON.stringify([{ id: "verify", argv: ["npm", "run", "verify"] }]),
        cleanup: { cleanupResult: "removed", forceUsed: false },
      }),
    });

    expect(result).toMatchObject({
      result: "ready",
      verificationBaseline: { verificationCommandId: "verify", exitCode: 0, result: "pass" },
      isolatedVerificationParity: { result: "pass", cleanup: { cleanupResult: "removed", forceUsed: false } },
    });
    expect(JSON.stringify(result)).not.toContain(h.repoPath);
  });

  it("reports isolated parity failure without leaking raw output or paths", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const h = await harness();
    const result = await evaluateReadiness({
      repoKey: "bookshelf",
      ...h,
      isolatedParity: () => ({
        result: "fail",
        reasonCode: "isolated-verification-parity-failed",
        isolated: {
          verification: {
            passed: false,
            lastResult: {
              id: "verify",
              exitCode: null,
              terminationKind: "output-overflow",
              signal: "SIGTERM",
              errorCode: "ENOBUFS",
              timedOut: false,
              elapsedMs: 10,
            },
          },
        },
        cleanup: { cleanupResult: "removed", forceUsed: false },
        rawOutput: "secret output",
      }),
    });

    expect(result).toMatchObject({
      result: "not-ready",
      reasonCode: "isolated-verification-parity-failed",
      isolatedVerificationParity: {
        result: "fail",
        terminationKind: "output-overflow",
        exitCode: null,
        signal: "SIGTERM",
        errorCode: "ENOBUFS",
        cleanup: { cleanupResult: "removed", forceUsed: false },
      },
    });
    expect(JSON.stringify(result)).not.toContain("secret output");
    expect(JSON.stringify(result)).not.toContain(h.repoPath);
  });

  it("resolves verification executables from PATH without invoking version probes", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const binDir = await temp("bin with spaces");
    await writeExecutable(
      path.join(binDir, "xcodebuild"),
      "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then exit 64; fi\nif [ \"$1\" = \"-version\" ]; then exit 0; fi\nexit 0\n",
    );
    const h = await harness({
      env: { PATH: binDir },
      loadVerification: () => [{ id: "ios-build", argv: ["xcodebuild", "-project", "App.xcodeproj", "build"] }],
      runVerification: () => [{ id: "ios-build", exitCode: 0, passed: true }],
    });
    const result = await evaluateReadiness({ repoKey: "bookshelf", ...h });
    expect(result).toMatchObject({ result: "ready", verificationBaseline: { verificationCommandId: "ios-build", exitCode: 0, result: "pass" } });
  });

  it("reports missing toolchain when argv[0] cannot be resolved from PATH", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const binDir = await temp("empty-bin-日本語");
    const h = await harness({
      env: { PATH: binDir },
      loadVerification: () => [{ id: "missing", argv: ["missing-tool", "verify"] }],
    });
    const result = await evaluateReadiness({ repoKey: "bookshelf", ...h });
    expect(result).toMatchObject({ result: "not-ready", reasonCode: "toolchain-executable-missing" });
  });

  it("accepts executable repo-local verification scripts and rejects symlink escapes", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness, resolveExecutableFromPath } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const h = await harness({
      loadVerification: () => [{ id: "verify", argv: ["./verify.sh"] }],
      runVerification: () => [{ id: "verify", exitCode: 0, passed: true }],
    });
    await writeExecutable(path.join(h.repoPath, "verify.sh"));
    expect(resolveExecutableFromPath("./verify.sh", h.env, { repoPath: h.repoPath })).toMatchObject({ ok: true });
    await expect(evaluateReadiness({ repoKey: "bookshelf", ...h })).resolves.toMatchObject({ result: "ready" });

    const outside = path.join(await temp("outside"), "verify.sh");
    await writeExecutable(outside);
    await fs.rm(path.join(h.repoPath, "verify.sh"));
    await fs.symlink(outside, path.join(h.repoPath, "verify.sh"));
    expect(resolveExecutableFromPath("./verify.sh", h.env, { repoPath: h.repoPath })).toMatchObject({ ok: false });
    await expect(evaluateReadiness({ repoKey: "bookshelf", ...h })).resolves.toMatchObject({
      result: "not-ready",
      reasonCode: "toolchain-executable-missing",
    });
  });

  it("keeps baseline verification responsible for functional failures after executable resolution", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateReadiness } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const binDir = await temp("bin-日本語");
    await writeExecutable(path.join(binDir, "tool-no-version"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then exit 64; fi\nexit 0\n");
    const h = await harness({
      env: { PATH: binDir },
      loadVerification: () => [{ id: "verify", argv: ["tool-no-version", "verify"] }],
      runVerification: () => {
        const e = new Error("fail") as Error & { reasonCode?: string; verificationResults?: unknown };
        e.reasonCode = "verification-failed";
        e.verificationResults = [{ id: "verify", exitCode: 1, passed: false }];
        throw e;
      },
    });
    const result = await evaluateReadiness({ repoKey: "bookshelf", ...h });
    expect(result).toMatchObject({ result: "not-ready", reasonCode: "verification-baseline-failed" });
  });

  it("resolves Windows PATHEXT candidates without shell invocation or probe args", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { resolveExecutableFromPath } = await import("../scripts/pipeline-readiness/readiness.mjs");
    const binDir = await temp("windows path");
    await writeExecutable(path.join(binDir, "tool.CMD"));
    const result = resolveExecutableFromPath("tool", { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, { platform: "win32" });
    expect(result).toMatchObject({ ok: true });
  });
});

describe("isolated verification parity", () => {
  async function makeRepo(prefix: string) {
    const repoPath = await temp(prefix);
    git(["init", "-b", "main"], repoPath);
    git(["config", "user.name", "Test User"], repoPath);
    git(["config", "user.email", "test@example.com"], repoPath);
    await fs.writeFile(
      path.join(repoPath, ".agent-kit.yml"),
      [
        "verificationCommands:",
        "  - id: verify",
        "    argv:",
        "      - node",
        "      - verify.mjs",
        "",
      ].join("\n"),
    );
    await fs.writeFile(path.join(repoPath, "verify.mjs"), "process.exit(0);\n");
    await fs.writeFile(path.join(repoPath, "AGENTS.md"), "# Agent\n");
    git(["add", "."], repoPath);
    git(["commit", "-m", "initial"], repoPath);
    return repoPath;
  }

  it("passes canonical and isolated verification at the same SHA with the same argv and cleans the probe without force", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runIsolatedVerificationParity } = await import("../scripts/pipeline-readiness/parity.mjs");
    const repoPath = await makeRepo("parity-repo");
    const worktreeRoot = await temp("parity-worktrees");
    const sourceCommit = git(["rev-parse", "HEAD"], repoPath);
    const gitCalls: string[][] = [];
    const result = await runIsolatedVerificationParity({
      repoPath,
      githubRepo: "owner/repo",
      defaultBranch: "main",
      sourceCommit,
      worktreeRoot,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      execText: (command: string, args: string[], options: { cwd: string }) => {
        if (command === "git") gitCalls.push(args);
        return git(args, options.cwd);
      },
    });

    expect(result).toMatchObject({
      result: "pass",
      canonical: { head: sourceCommit, verification: { passed: true } },
      isolated: { head: sourceCommit, verification: { passed: true } },
      argvMatched: true,
      cleanup: { cleanupResult: "removed", forceUsed: false },
    });
    expect(gitCalls.some((args) => args.includes("--force"))).toBe(false);
  });

  it("classifies missing ignored non-secret config without copying secret-like artifacts", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { inspectLocalArtifactParity } = await import("../scripts/pipeline-readiness/parity.mjs");
    const canonical = await temp("artifact-canonical");
    const isolated = await temp("artifact-isolated");
    await fs.mkdir(path.join(canonical, "Config"), { recursive: true });
    await fs.writeFile(path.join(canonical, "Config/Local.xcconfig"), "SAFE=1\n");
    await fs.writeFile(path.join(canonical, "Config/Secrets.local.xcconfig"), "SECRET=1\n");
    await fs.writeFile(path.join(canonical, ".gitignore"), "Config/*.xcconfig\n");

    const result = inspectLocalArtifactParity({ canonicalPath: canonical, isolatedPath: isolated });

    expect(result.missingIgnoredArtifacts).toEqual([
      { path: "Config/Local.xcconfig", kind: "xcconfig", secretLike: false, existsInCanonical: true, existsInIsolated: false },
      { path: "Config/Secrets.local.xcconfig", kind: "xcconfig", secretLike: true, existsInCanonical: true, existsInIsolated: false },
    ]);
    expect(await fs.readdir(isolated)).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("SECRET=1");
  });

  it("preserves a dirty probe and reports argv or SHA mismatch", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runIsolatedVerificationParity } = await import("../scripts/pipeline-readiness/parity.mjs");
    const repoPath = await makeRepo("parity-dirty");
    const worktreeRoot = await temp("parity-dirty-worktrees");
    const sourceCommit = git(["rev-parse", "HEAD"], repoPath);
    const result = await runIsolatedVerificationParity({
      repoPath,
      githubRepo: "owner/repo",
      defaultBranch: "main",
      sourceCommit,
      worktreeRoot,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      execText: (command: string, args: string[], options: { cwd: string }) => git(args, options.cwd),
      runVerification: ({ worktreePath }: { worktreePath: string }) => {
        execFileSync("node", ["-e", "require('fs').writeFileSync('dirty.txt','1')"], { cwd: worktreePath });
        return [{ id: "verify", exitCode: 0, passed: true, terminationKind: "exit-zero", signal: null, errorCode: null, elapsedMs: 1, timedOut: false }];
      },
    });

    expect(result.cleanup).toMatchObject({ cleanupResult: "preserved-dirty", forceUsed: false });
  });
});

describe("failure taxonomy", () => {
  it("classifies policy, environment, and implementation verification failures", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { classifyFailure } = await import("../scripts/write-pipeline/failure-taxonomy.mjs");
    expect(classifyFailure("protected-path-changed")).toBe("TERMINAL_POLICY_FAILURE");
    expect(classifyFailure("git-identity-missing")).toBe("RETRYABLE_ENVIRONMENT_FAILURE");
    expect(classifyFailure("verification-failed", { baselinePassed: true })).toBe("IMPLEMENTATION_VERIFICATION_FAILURE");
  });
});

describe("repair and resume", () => {
  it("classifies only changed implementation verification failures as repair eligible", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateRepairEligibility } = await import("../scripts/write-pipeline/repair.mjs");
    expect(evaluateRepairEligibility({ reasonCode: "verification-failed", baselinePassed: true, terminationKind: "exit-nonzero" })).toMatchObject({ eligible: true, failureClass: "IMPLEMENTATION_VERIFICATION_FAILURE" });
    for (const input of [
      { reasonCode: "verification-failed", baselinePassed: false, terminationKind: "exit-nonzero" },
      { reasonCode: "toolchain-executable-missing", baselinePassed: true, terminationKind: "exit-nonzero" },
      { reasonCode: "verification-failed", baselinePassed: true, terminationKind: "timeout" },
      { reasonCode: "verification-failed", baselinePassed: true, terminationKind: "signal" },
      { reasonCode: "verification-failed", baselinePassed: true, terminationKind: "spawn-failed" },
      { reasonCode: "github-auth-failed", baselinePassed: true, terminationKind: "exit-nonzero" },
      { reasonCode: "protected-path-changed", baselinePassed: true, terminationKind: "exit-nonzero" },
      { reasonCode: "human-stop-requested", baselinePassed: true, terminationKind: "exit-nonzero" },
      { reasonCode: "approval-context-invalid", baselinePassed: true, terminationKind: "exit-nonzero" },
    ]) {
      expect(evaluateRepairEligibility(input).eligible).toBe(false);
    }
  });

  it("repairs verification failures up to two attempts without persisting raw output", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runBoundedRepairLoop } = await import("../scripts/write-pipeline/repair.mjs");
    let attempts = 0;
    const result = await runBoundedRepairLoop({
      maxAttempts: 2,
      verify: () => (attempts++ === 0 ? { passed: false, commandId: "verify", exitCode: 1, stdout: "secret output", stderr: "trace" } : { passed: true, commandId: "verify", exitCode: 0, stdout: "", stderr: "" }),
      repair: async (context: Record<string, unknown>) => {
        expect(JSON.stringify(context)).toContain("verify");
        expect(JSON.stringify(context)).toContain("secret output");
      },
      inspectSafety: () => ({ ok: true }),
    });
    expect(result.result).toBe("verified");
    expect(JSON.stringify(result)).not.toContain("secret output");
  });

  it("blocks after two failed repairs and terminal-blocks unsafe repair diffs", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runBoundedRepairLoop } = await import("../scripts/write-pipeline/repair.mjs");
    const exhausted = await runBoundedRepairLoop({ maxAttempts: 2, verify: () => ({ passed: false, commandId: "verify", exitCode: 1, stdout: "raw", stderr: "" }), repair: async () => {}, inspectSafety: () => ({ ok: true }) });
    expect(exhausted).toMatchObject({ result: "blocked", reasonCode: "repair-attempts-exhausted", repairAttempts: 2 });
    const unsafe = await runBoundedRepairLoop({ maxAttempts: 2, verify: () => ({ passed: false, commandId: "verify", exitCode: 1, stdout: "", stderr: "" }), repair: async () => {}, inspectSafety: () => ({ ok: false, reasonCode: "protected-path-changed" }) });
    expect(unsafe).toMatchObject({ result: "blocked", reasonCode: "protected-path-changed", failureClass: "TERMINAL_POLICY_FAILURE" });
  });

  it("does not classify verification environment failures as source-code repairable", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { evaluateRepairEligibility } = await import("../scripts/write-pipeline/repair.mjs");
    expect(evaluateRepairEligibility({ reasonCode: "verification-environment-missing", baselinePassed: true, terminationKind: "exit-nonzero" })).toMatchObject({
      eligible: false,
      reasonCode: "verification-environment-missing",
      failureClass: "RETRYABLE_ENVIRONMENT_FAILURE",
    });
    expect(evaluateRepairEligibility({ reasonCode: "toolchain-dependency-missing", baselinePassed: true, terminationKind: "exit-nonzero" })).toMatchObject({
      eligible: false,
      reasonCode: "toolchain-dependency-missing",
      failureClass: "RETRYABLE_ENVIRONMENT_FAILURE",
    });
  });

  it("binds approval context and rejects issue, base, digest, branch, remote, and policy drift", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { approvalContextDigest, issueBodyDigest, validateResumeCheckpoint } = await import("../scripts/write-pipeline/resume.mjs");
    expect(issueBodyDigest("same body")).toBe(issueBodyDigest("same body"));
    expect(issueBodyDigest("same body")).not.toBe(issueBodyDigest("changed body"));
    const digest = approvalContextDigest({ owner: "kyamada1928", name: "BookShelf", issueNumber, issueBodyDigest: "a".repeat(64), baseCommitSha: "1".repeat(40) });
    expect(digest).toBe(approvalContextDigest({ owner: "kyamada1928", name: "BookShelf", issueNumber, issueBodyDigest: "a".repeat(64), baseCommitSha: "1".repeat(40) }));
    const checkpoint = { owner: "kyamada1928", name: "BookShelf", issueNumber, approvalContextDigest: digest, baseCommitSha: "1".repeat(40), changeSetDigest: "b".repeat(64), branchName: "agent/issue-14-implementation", remoteSha: null, failureClass: "RETRYABLE_ENVIRONMENT_FAILURE" };
    expect(validateResumeCheckpoint({ checkpoint, current: { ...checkpoint, issueBodyDigest: "a".repeat(64), issueOpen: true, headSha: "1".repeat(40) } }).ok).toBe(true);
    for (const patch of [{ owner: "other" }, { name: "Other" }, { issueNumber: 99 }, { issueBodyDigest: "c".repeat(64) }, { baseCommitSha: "2".repeat(40) }, { changeSetDigest: "c".repeat(64) }, { branchName: "drift" }, { remoteSha: "3".repeat(40) }]) {
      expect(validateResumeCheckpoint({ checkpoint, current: { ...checkpoint, issueBodyDigest: "a".repeat(64), issueOpen: true, headSha: "1".repeat(40), ...patch } }).ok).toBe(false);
    }
    expect(validateResumeCheckpoint({ checkpoint: { ...checkpoint, approvalContextDigest: "f".repeat(64) }, current: { ...checkpoint, issueBodyDigest: "a".repeat(64), issueOpen: true, headSha: "1".repeat(40) } })).toEqual({ ok: false, reasonCode: "approval-context-invalid" });
    expect(validateResumeCheckpoint({ checkpoint: { ...checkpoint, approvalContextDigest: undefined }, current: { ...checkpoint, issueBodyDigest: "a".repeat(64), issueOpen: true, headSha: "1".repeat(40) } })).toEqual({ ok: false, reasonCode: "approval-context-missing" });
    expect(validateResumeCheckpoint({ checkpoint: { ...checkpoint, failureClass: "TERMINAL_POLICY_FAILURE" }, current: { ...checkpoint, issueBodyDigest: "a".repeat(64), issueOpen: true, headSha: "1".repeat(40) } }).ok).toBe(false);
  });

  it("preserves attempt count and resumes from verification checkpoints without rerunning Codex", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { nextRepairStep } = await import("../scripts/write-pipeline/repair.mjs");
    expect(nextRepairStep({ repairAttemptCount: 1, repairState: "verification-pending" })).toEqual({ action: "verify", repairAttemptCount: 1 });
    expect(nextRepairStep({ repairAttemptCount: 2, repairState: "repairing" })).toEqual({ action: "exhaust", repairAttemptCount: 2 });
    expect(nextRepairStep({ repairAttemptCount: 0, repairState: "eligible" })).toEqual({ action: "repair", repairAttemptCount: 1 });
  });
});

describe("write pipeline orchestrator", () => {
  it("does not start write when readiness fails", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    let writeStarted = false;
    const result = await runWritePipeline({ repoKey: "bookshelf", issueNumber, readiness: () => ({ result: "not-ready", reasonCode: "verification-baseline-failed" }), write: async () => { writeStarted = true; }, commit: () => {}, publish: () => {} });
    expect(result).toMatchObject({ result: "not-ready", reasonCode: "verification-baseline-failed" });
    expect(writeStarted).toBe(false);
  });

  it("runs readiness, write, commit, quality gate, and publish to draft PR without merge, main push, or force push APIs", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      readiness: () => ({ result: "ready" }),
      write: async () => (calls.push("write"), { result: "implemented" }),
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "a".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/safe/worktree", runId: "run-1" }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 99 }),
      merge: () => calls.push("merge"),
      pushMain: () => calls.push("push-main"),
      forcePush: () => calls.push("force-push"),
    });
    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 99 });
    expect(calls).toEqual(["write", "commit", "quality-gate", "publish"]);
  });

  it("continues an implemented claim to commit without rerunning Codex implementation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const result = await runWritePipeline({
      repoKey: "idea-foundry",
      issueNumber,
      resumeRunId: "run-implemented",
      readiness: () => ({ result: "ready", verificationBaseline: { result: "pass", verificationCommandId: "unit" } }),
      readExistingImplementation: () => ({
        result: "implemented",
        reasonCode: "implemented-pending-commit",
        changeSetDigest: "b".repeat(64),
        changedFileCount: 12,
        addedLines: 120,
        deletedLines: 3,
      }),
      write: async () => {
        calls.push("write");
        return { result: "implemented" };
      },
      implementationVerification: async () => {
        calls.push("verify");
        return { passed: true, commandId: "unit", exitCode: 0, terminationKind: "exit-zero" };
      },
      updateRepairClaim: async () => {},
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "c".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/safe/worktree", runId: "run-implemented" }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 109 }),
    });
    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 109 });
    expect(calls).toEqual(["verify", "commit", "quality-gate", "publish"]);
  });

  it("routes committed attempts directly to publish without invoking implementation or commit runners", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const commitSha = "e".repeat(40);
    const result = await runWritePipeline({
      repoKey: "idea-foundry",
      issueNumber,
      resumeRunId: "run-committed",
      readiness: () => ({
        result: "ready",
        attemptState: {
          classification: "COMMITTED",
          reasonCode: null,
          allowedNextAction: "CONTINUE_POST_COMMIT",
          runId: "run-committed",
          executionStage: "implementation-completed",
        },
      }),
      write: async () => {
        calls.push("write");
        return { result: "implemented" };
      },
      readExistingImplementation: () => {
        calls.push("read-existing-implementation");
        return null;
      },
      implementationVerification: async () => {
        calls.push("verify");
        return { passed: true, commandId: "unit", exitCode: 0, terminationKind: "exit-zero" };
      },
      commit: () => (calls.push("commit"), { result: "committed", commitSha }),
      resolveQualityGateTarget: () => (calls.push("quality-gate-target"), { repoPath: "/safe/worktree", runId: "run-committed" }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 119, commitSha }),
      notify: async () => (calls.push("notify"), { delivered: true }),
    });
    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 119, notification: { delivered: true } });
    expect(calls).toEqual(["publish", "notify"]);
  });

  it("fails closed for unsupported write-attempt actions without falling through to write runner", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const result = await runWritePipeline({
      repoKey: "idea-foundry",
      issueNumber,
      resumeRunId: "run-unknown",
      readiness: () => ({
        result: "ready",
        attemptState: {
          classification: "FUTURE_STATE",
          reasonCode: null,
          allowedNextAction: "FUTURE_ACTION",
          runId: "run-unknown",
        },
      }),
      write: async () => {
        calls.push("write");
        return { result: "implemented" };
      },
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "f".repeat(40) }),
      publish: () => (calls.push("publish"), { result: "pr-open" }),
    });
    expect(result).toMatchObject({ result: "blocked", reasonCode: "unsupported-write-attempt-action" });
    expect(calls).toEqual([]);
  });

  it.each([
    ["BLOCKED_INTEGRITY", null],
    ["TERMINAL_SUCCESS", null],
    ["FUTURE_STATE", "FUTURE_ACTION"],
  ])("does not route %s to any runner", async (classification, allowedNextAction) => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const result = await runWritePipeline({
      repoKey: "idea-foundry",
      issueNumber,
      resumeRunId: "run-blocked",
      readiness: () => ({
        result: "ready",
        attemptState: {
          classification,
          reasonCode: classification === "BLOCKED_INTEGRITY" ? "repo-mismatch" : null,
          allowedNextAction,
          runId: "run-blocked",
        },
      }),
      write: async () => {
        calls.push("write");
        return { result: "implemented" };
      },
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "f".repeat(40) }),
      publish: () => (calls.push("publish"), { result: "pr-open" }),
    });
    expect(result).toMatchObject({ result: "blocked", reasonCode: "unsupported-write-attempt-action" });
    expect(calls).toEqual([]);
  });

  it("repairs an implementation verification failure before commit and then reuses the normal publish flow", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    let verificationAttempts = 0;
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      readiness: () => ({ result: "ready", verificationBaseline: { result: "pass", verificationCommandId: "unit" } }),
      write: async () => (calls.push("write"), { result: "implemented", worktreePath: "/safe/worktree", approvalContextDigest: "a".repeat(64), changeSetDigest: "b".repeat(64) }),
      implementationVerification: async () => {
        calls.push("verify");
        verificationAttempts += 1;
        return verificationAttempts === 1
          ? { passed: false, reasonCode: "verification-failed", commandId: "unit", exitCode: 1, terminationKind: "exit-nonzero", stdout: "TOKEN=secret", stderr: "/Users/example/tmp/project/src/add.js:1" }
          : { passed: true, commandId: "unit", exitCode: 0, terminationKind: "exit-zero" };
      },
      repair: async (context: Record<string, unknown>) => {
        calls.push("repair");
        expect(context).toMatchObject({ repairAttemptNumber: 1, attemptsLeft: 1, verificationCommandId: "unit" });
        expect(JSON.stringify(context)).not.toContain("TOKEN=secret");
        expect(JSON.stringify(context)).not.toContain("/Users/example");
      },
      inspectRepairSafety: () => (calls.push("safety"), { ok: true, changeSetDigest: "c".repeat(64) }),
      updateRepairClaim: async (patch: Record<string, unknown>) => {
        calls.push(`claim:${patch.repairState}`);
      },
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "d".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/safe/worktree", runId: "run-1" }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 101 }),
    });
    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 101 });
    expect(calls).toEqual(["write", "verify", "claim:repairing", "repair", "safety", "claim:verification-pending", "verify", "claim:succeeded", "commit", "quality-gate", "publish"]);
  });

  it("reconciles a repaired interrupted attempt before trusted verification and commit continuation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const preRepairDigest = "b".repeat(64);
    const postRepairDigest = "c".repeat(64);
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      resumeRunId: "run-repaired",
      readiness: () => ({
        result: "ready",
        verificationBaseline: { result: "pass", verificationCommandId: "verify" },
        attemptState: {
          classification: "IMPLEMENTED_PENDING_COMMIT",
          allowedNextAction: "CONTINUE_POST_IMPLEMENTATION",
          runId: "run-repaired",
        },
      }),
      readExistingImplementation: () => ({
        result: "implemented",
        reasonCode: "implemented-pending-commit",
        worktreePath: "/safe/worktree",
        changeSetDigest: preRepairDigest,
        changedFileCount: 9,
        addedLines: 785,
        deletedLines: 12,
        repairState: "repairing",
        repairAttemptCount: 1,
        verificationCheckpoint: "failed",
      }),
      write: async () => {
        calls.push("write");
        return { result: "implemented" };
      },
      repair: async () => {
        calls.push("repair");
      },
      inspectRepairSafety: () => (calls.push("safety"), { ok: true, changeSetDigest: postRepairDigest, changedFileCount: 9, addedLines: 785, deletedLines: 12 }),
      implementationVerification: async () => (calls.push("verify"), { passed: true, commandId: "verify", exitCode: 0, terminationKind: "exit-zero" }),
      updateRepairClaim: async (patch: Record<string, unknown>) => {
        calls.push(`claim:${patch.repairState}:${patch.changeSetDigest ?? ""}:${patch.postRepairDiffDigest ?? ""}:${patch.verificationCheckpoint ?? ""}`);
      },
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "d".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/safe/worktree", runId: "run-repaired" }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 102 }),
    });
    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 102 });
    expect(calls).toEqual([
      `safety`,
      `claim:verification-pending:${postRepairDigest}:${postRepairDigest}:targeted-retry-pending`,
      "verify",
      "claim:succeeded:::passed",
      "commit",
      "quality-gate",
      "publish",
    ]);
  });

  it("uses identity-only handoff for interrupted repair before digest reconciliation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const preRepairDigest = "b".repeat(64);
    const postRepairDigest = "c".repeat(64);
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      resumeRunId: "run-repaired",
      readiness: () => ({
        result: "ready",
        verificationBaseline: { result: "pass", verificationCommandId: "verify" },
        attemptState: { classification: "IMPLEMENTED_PENDING_COMMIT", allowedNextAction: "CONTINUE_POST_IMPLEMENTATION", runId: "run-repaired" },
      }),
      readExistingImplementation: undefined,
      loadExistingImplementation: () => ({
        claim: {
          state: "implemented",
          runId: "run-repaired",
          repairState: "repairing",
          repairAttemptCount: 1,
          verificationCheckpoint: "failed",
          changeSetDigest: preRepairDigest,
          changedFileCount: 9,
          addedLines: 785,
          deletedLines: 12,
        },
        handoff: {
          worktreePath: "/safe/worktree",
          changeSetDigest: postRepairDigest,
          inspection: { changedFileCount: 9, addedLines: 785, deletedLines: 12 },
        },
      }),
      write: async () => (calls.push("write"), { result: "implemented" }),
      inspectRepairSafety: () => (calls.push("safety"), { ok: true, changeSetDigest: postRepairDigest, changedFileCount: 9, addedLines: 785, deletedLines: 12 }),
      updateRepairClaim: async (patch: Record<string, unknown>) => calls.push(`claim:${patch.repairState}:${patch.changeSetDigest ?? ""}`),
      implementationVerification: async () => (calls.push("verify"), { passed: true, commandId: "verify", exitCode: 0, terminationKind: "exit-zero" }),
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "d".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/safe/worktree", runId: "run-repaired" }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 104 }),
    });
    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 104 });
    expect(calls).toEqual([
      "safety",
      `claim:verification-pending:${postRepairDigest}`,
      "verify",
      "claim:succeeded:",
      "commit",
      "quality-gate",
      "publish",
    ]);
  });

  it("checkpoints repaired output before full handoff digest validation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { validateHandoff } = await import("../scripts/commit-runner/handoff.mjs");
    const fixture = await repairHandoffFixture();
    const calls: string[] = [];
    const notified: Array<Record<string, unknown>> = [];
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      resumeRunId: fixture.runId,
      env: fixture.env,
      notify: async (input: Record<string, unknown>) => (notified.push(input), null),
      readiness: () => ({
        result: "ready",
        verificationBaseline: { result: "pass", verificationCommandId: "verify" },
        attemptState: {
          classification: "IMPLEMENTED_PENDING_COMMIT",
          allowedNextAction: "CONTINUE_POST_IMPLEMENTATION",
          runId: fixture.runId,
        },
      }),
      implementationVerification: async () => {
        calls.push("verify");
        const claim = JSON.parse(await fs.readFile(fixture.claimPath, "utf8"));
        validateHandoff({
          repoPath: fixture.repoPath,
          githubRepo: "kyamada1928/BookShelf",
          issueNumber,
          claim,
          env: fixture.env,
        });
        return { passed: true, commandId: "verify", exitCode: 0, terminationKind: "exit-zero" };
      },
      write: async () => (calls.push("write"), { result: "implemented" }),
      repair: async () => calls.push("repair"),
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "d".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: fixture.worktreePath, runId: fixture.runId }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 105 }),
    });

    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 105 });
    const claim = JSON.parse(await fs.readFile(fixture.claimPath, "utf8"));
    expect(claim.preRepairDiffDigest).toBe(fixture.preRepairDigest);
    expect(claim.postRepairDiffDigest).toBe(fixture.postRepairDigest);
    expect(claim.changeSetDigest).toBe(fixture.postRepairDigest);
    expect(claim.repairState).toBe("succeeded");
    expect(claim.verificationCheckpoint).toBe("passed");
    await fs.appendFile(path.join(fixture.worktreePath, "src/app.ts"), "export const driftAfterCheckpoint = 4;\n");
    expect(() =>
      validateHandoff({
        repoPath: fixture.repoPath,
        githubRepo: "kyamada1928/BookShelf",
        issueNumber,
        claim,
        env: fixture.env,
      }),
    ).toThrow(expect.objectContaining({ reasonCode: "preserved-worktree-drift" }));
    expect(calls).toEqual(["verify", "commit", "quality-gate", "publish"]);
    expect(notified).toEqual([expect.objectContaining({ repoKey: "bookshelf", issueNumber, env: fixture.env })]);
    expect(await fixture.openClawCalls()).toEqual([]);
  });

  it("blocks protected-path changes during interrupted repair safety inspection", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const fixture = await repairHandoffFixture({ protectedRepair: true });
    const notified: unknown[] = [];
    await expect(
      runWritePipeline({
        repoKey: "bookshelf",
        issueNumber,
        resumeRunId: fixture.runId,
        env: fixture.env,
        notify: async (input: unknown) => (notified.push(input), null),
        readiness: () => ({
          result: "ready",
          verificationBaseline: { result: "pass", verificationCommandId: "verify" },
          attemptState: {
            classification: "IMPLEMENTED_PENDING_COMMIT",
            allowedNextAction: "CONTINUE_POST_IMPLEMENTATION",
            runId: fixture.runId,
          },
        }),
        write: async () => ({ result: "implemented" }),
      }),
    ).rejects.toMatchObject({ reasonCode: "protected-path-changed" });
    const claim = JSON.parse(await fs.readFile(fixture.claimPath, "utf8"));
    expect(claim.postRepairDiffDigest).toBeUndefined();
    expect(claim.changeSetDigest).toBe(fixture.preRepairDigest);
    expect(claim.repairState).toBe("repairing");
    expect(notified).toEqual([]);
    expect(await fixture.openClawCalls()).toEqual([]);
  });

  it("does not reconcile when immutable handoff identity validation fails", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    await expect(
      runWritePipeline({
        repoKey: "bookshelf",
        issueNumber,
        resumeRunId: "wrong-run",
        readiness: () => ({
          result: "ready",
          verificationBaseline: { result: "pass", verificationCommandId: "verify" },
          attemptState: { classification: "IMPLEMENTED_PENDING_COMMIT", allowedNextAction: "CONTINUE_POST_IMPLEMENTATION", runId: "wrong-run" },
        }),
        loadExistingImplementation: () => {
          throw Object.assign(new Error("Write claim runId does not match resume context"), { reasonCode: "write-claim-run-id-mismatch" });
        },
        inspectRepairSafety: () => (calls.push("safety"), { ok: true, changeSetDigest: "c".repeat(64) }),
        updateRepairClaim: async () => calls.push("claim"),
        write: async () => (calls.push("write"), { result: "implemented" }),
      }),
    ).rejects.toMatchObject({ reasonCode: "write-claim-run-id-mismatch" });
    expect(calls).toEqual([]);
  });

  it("resumes a verified repaired attempt directly to commit without duplicate repair or verification", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const postRepairDigest = "c".repeat(64);
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      resumeRunId: "run-verified-repair",
      readiness: () => ({
        result: "ready",
        verificationBaseline: { result: "pass", verificationCommandId: "verify" },
        attemptState: {
          classification: "IMPLEMENTED_PENDING_COMMIT",
          allowedNextAction: "CONTINUE_POST_IMPLEMENTATION",
          runId: "run-verified-repair",
        },
      }),
      readExistingImplementation: () => ({
        result: "implemented",
        reasonCode: "implemented-pending-commit",
        worktreePath: "/safe/worktree",
        changeSetDigest: postRepairDigest,
        changedFileCount: 9,
        addedLines: 785,
        deletedLines: 12,
        repairState: "succeeded",
        repairAttemptCount: 1,
        verificationCheckpoint: "passed",
        postRepairDiffDigest: postRepairDigest,
      }),
      write: async () => (calls.push("write"), { result: "implemented" }),
      repair: async () => calls.push("repair"),
      implementationVerification: async () => (calls.push("verify"), { passed: true }),
      inspectRepairSafety: () => (calls.push("safety"), { ok: true, changeSetDigest: postRepairDigest }),
      updateRepairClaim: async () => calls.push("claim"),
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "d".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/safe/worktree", runId: "run-verified-repair" }),
      qualityGate: () => (calls.push("quality-gate"), { result: "PASS" }),
      publish: () => (calls.push("publish"), { result: "pr-open", pullRequestNumber: 103 }),
    });
    expect(result).toMatchObject({ result: "pr-open", pullRequestNumber: 103 });
    expect(calls).toEqual(["commit", "quality-gate", "publish"]);
  });

  it("blocks without duplicate repair when trusted verification fails after repaired output is checkpointed", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const postRepairDigest = "c".repeat(64);
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      resumeRunId: "run-repair-verify-fail",
      readiness: () => ({
        result: "ready",
        verificationBaseline: { result: "pass", verificationCommandId: "verify" },
        attemptState: {
          classification: "IMPLEMENTED_PENDING_COMMIT",
          allowedNextAction: "CONTINUE_POST_IMPLEMENTATION",
          runId: "run-repair-verify-fail",
        },
      }),
      readExistingImplementation: () => ({
        result: "implemented",
        reasonCode: "implemented-pending-commit",
        worktreePath: "/safe/worktree",
        changeSetDigest: postRepairDigest,
        changedFileCount: 9,
        addedLines: 785,
        deletedLines: 12,
        repairState: "verification-pending",
        repairAttemptCount: 1,
        verificationCheckpoint: "targeted-retry-pending",
        postRepairDiffDigest: postRepairDigest,
      }),
      write: async () => (calls.push("write"), { result: "implemented" }),
      repair: async () => calls.push("repair"),
      inspectRepairSafety: () => (calls.push("safety"), { ok: true, changeSetDigest: postRepairDigest }),
      implementationVerification: async () => (calls.push("verify"), { passed: false, reasonCode: "verification-failed", commandId: "verify", exitCode: 1, terminationKind: "exit-nonzero" }),
      updateRepairClaim: async (patch: Record<string, unknown>) => calls.push(`claim:${patch.repairState}:${patch.verificationCheckpoint}:${patch.lastRepairResult}`),
      commit: () => (calls.push("commit"), { result: "committed", commitSha: "d".repeat(40) }),
      publish: () => (calls.push("publish"), { result: "pr-open" }),
    });
    expect(result).toMatchObject({ result: "blocked", reasonCode: "verification-failed", repairAttempts: 1, verificationCommandId: "verify", exitCode: 1 });
    expect(calls).toEqual(["verify", "claim:exhausted:failed:verification-failed"]);
  });

  it("blocks after a failed post-repair trusted verification without commit, push, or PR", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      readiness: () => ({ result: "ready", verificationBaseline: { result: "pass" } }),
      write: async () => ({ result: "implemented", worktreePath: "/safe/worktree", approvalContextDigest: "a".repeat(64), changeSetDigest: "b".repeat(64) }),
      implementationVerification: async () => ({ passed: false, reasonCode: "verification-failed", commandId: "unit", exitCode: 1, terminationKind: "exit-nonzero", stdout: "raw failure", stderr: "" }),
      repair: async () => {
        calls.push("repair");
      },
      inspectRepairSafety: () => ({ ok: true, changeSetDigest: "c".repeat(64) }),
      updateRepairClaim: async () => {},
      commit: () => calls.push("commit"),
      publish: () => calls.push("publish"),
    });
    expect(result).toMatchObject({ result: "blocked", reasonCode: "verification-failed", repairAttempts: 1, verificationCommandId: "unit" });
    expect(calls).toEqual(["repair"]);
  });
});

describe("test isolation from the live OpenClaw gateway", () => {
  it("cannot resolve the live Telegram target from the repair fixture even with NODE_ENV=test", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { resolveTelegramTarget } = await import("../scripts/telegram-notify/transport.mjs");
    const fixture = await repairHandoffFixture();
    expect(fixture.env.NODE_ENV).toBe("test");
    expect(fixture.env.HOME).not.toBe(process.env.HOME);
    expect(() => resolveTelegramTarget(fixture.env)).toThrow(/AGENT_KIT_TELEGRAM_TARGET is required/);
  });

  it("routes an OpenClaw send to the failing sentinel, never the real openclaw binary", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { sendTelegramViaOpenClaw } = await import("../scripts/telegram-notify/transport.mjs");
    const fixture = await repairHandoffFixture();
    expect(path.basename(fixture.env.AGENT_KIT_OPENCLAW_BIN)).toBe("openclaw-sentinel");
    await expect(sendTelegramViaOpenClaw("probe", { env: { ...fixture.env, AGENT_KIT_TELEGRAM_TARGET: "1" } })).rejects.toThrow("Telegram send failed");
    const openClawCalls = await fixture.openClawCalls();
    expect(openClawCalls).toHaveLength(1);
    expect(openClawCalls[0]).toMatch(/^message send --channel telegram --target 1 /);
  });

  it("the default notify path of a blocked repair run spawns no OpenClaw and makes no GitHub mutation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const fixture = await repairHandoffFixture();
    const commands: string[] = [];
    const execText = (command: string, args: string[]) => {
      const joined = args.join(" ");
      commands.push(`${path.basename(command)} ${joined}`);
      if (joined === "remote get-url origin") return `https://github.com/${repo}.git`;
      if (joined === "api user --jq .login") return "kyamada1928";
      if (joined.startsWith("repo view")) return JSON.stringify({ nameWithOwner: repo, viewerPermission: "ADMIN" });
      if (joined === `api repos/${repo}/issues/${issueNumber}`) return JSON.stringify({ number: issueNumber, state: "open", title: "x", labels: [{ name: "agent:blocked" }] });
      throw new Error(`unexpected ${joined}`);
    };
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber,
      resumeRunId: fixture.runId,
      env: fixture.env,
      execText,
      readiness: () => ({
        result: "ready",
        verificationBaseline: { result: "pass", verificationCommandId: "verify" },
        attemptState: { classification: "IMPLEMENTED_PENDING_COMMIT", allowedNextAction: "CONTINUE_POST_IMPLEMENTATION", runId: fixture.runId },
      }),
      readExistingImplementation: () => ({
        result: "implemented",
        reasonCode: "implemented-pending-commit",
        worktreePath: "/safe/worktree",
        changeSetDigest: "c".repeat(64),
        repairState: "verification-pending",
        repairAttemptCount: 1,
        verificationCheckpoint: "targeted-retry-pending",
        postRepairDiffDigest: "c".repeat(64),
      }),
      implementationVerification: async () => ({ passed: false, reasonCode: "verification-failed", commandId: "verify", exitCode: 1, terminationKind: "exit-nonzero" }),
      updateRepairClaim: async () => {},
      write: async () => ({ result: "implemented" }),
    });
    expect(result).toMatchObject({ result: "blocked", reasonCode: "verification-failed" });
    expect(result.notification).toMatchObject({ eventType: "blocked", result: "delivery-failed", reasonCode: "telegram-send-failed", delivered: false });
    expect(await fixture.openClawCalls()).toEqual([]);
    expect(commands).toContain(`gh api repos/${repo}/issues/${issueNumber}`);
    expect(commands.every((entry) => /^(git remote get-url origin|gh api user --jq \.login|gh repo view |gh api repos\/[^ ]+\/issues\/\d+$)/.test(entry))).toBe(true);
  });
});
