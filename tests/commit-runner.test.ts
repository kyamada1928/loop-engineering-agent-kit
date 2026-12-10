import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * M-11c unit coverage. Every test stays local: no network, no real GitHub, and
 * no checkout outside the temporary directories created here.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];
const itUnix = process.platform === "win32" ? it.skip : it;

const GITHUB_REPO = "kyamada1928/BookShelf";
const ISSUE_NUMBER = 12;
const BRANCH = "agent/issue-12-implementation";
const RUN_ID = "m11b-run-1";
const DIGEST = createHash("sha256").update("change-set").digest("hex");

type ExecText = (command: string, args: string[], options?: { cwd?: string; input?: string }) => string;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-commit-runner-${prefix}-`));
  tempDirs.push(dir);
  return fs.realpath(dir);
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr ?? ""}`);
  return (result.stdout ?? "").trim();
}

async function makeGitRepo(prefix: string, options: { identity?: boolean } = {}): Promise<string> {
  const repo = await makeTempDir(prefix);
  git(["init", "-q", "-b", "main"], repo);
  if (options.identity !== false) {
    git(["config", "user.email", "agent-kit@example.com"], repo);
    git(["config", "user.name", "agent kit"], repo);
  }
  await fs.writeFile(path.join(repo, "README.md"), "# fixture\n");
  git(["add", "-A"], repo);
  git(["-c", "user.email=seed@example.com", "-c", "user.name=seed", "commit", "-qm", "init"], repo);
  return repo;
}

function implementedClaim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: RUN_ID,
    pid: 4242,
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:05:00.000Z",
    repositoryOwner: "kyamada1928",
    repositoryName: "BookShelf",
    issueNumber: ISSUE_NUMBER,
    state: "implemented",
    reasonCode: "implemented-pending-commit",
    baseCommitSha: "1".repeat(40),
    codexExitCode: 0,
    changeSetDigest: DIGEST,
    changedFileCount: 2,
    addedLines: 3,
    deletedLines: 0,
    ...overrides,
  };
}

/**
 * Wire the runner to fake `gh` output so orchestration can be exercised without
 * a network or a real GitHub repository.
 */
async function makeRunnerHarness(
  options: { labels?: string[]; writeClaim?: Record<string, unknown> | null } = {},
): Promise<{
  stateRoot: string;
  repoPath: string;
  stdout: string[];
  stderr: string[];
  deps: Record<string, unknown>;
}> {
  const repoPath = await makeTempDir("runner-repo");
  await fs.mkdir(path.join(repoPath, ".git"), { recursive: true });
  const stateRoot = await makeTempDir("runner-state");
  await writeJson(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-12", "claim.json"), {
    schemaVersion: 1,
    runId: "read-only-run",
    pid: 4242,
    createdAt: "2026-07-27T00:00:00.000Z",
    state: "analyzed",
    repositoryOwner: "kyamada1928",
    repositoryName: "BookShelf",
    issueNumber: ISSUE_NUMBER,
  });
  const writeClaim = options.writeClaim === undefined ? implementedClaim() : options.writeClaim;
  if (writeClaim) {
    await writeJson(
      path.join(stateRoot, "write-claims", "kyamada1928--BookShelf", "issue-12", "claim.json"),
      writeClaim,
    );
  }
  const mapFile = path.join(await makeTempDir("runner-map"), "repo-map.json");
  await writeJson(mapFile, { schemaVersion: 1, repositories: { fixture: repoPath } });

  const stdout: string[] = [];
  const stderr: string[] = [];
  const labels = options.labels ?? ["agent:implementing", "enhancement"];
  const execText: ExecText = (command, args) => {
    const joined = args.join(" ");
    if (joined === "remote get-url origin") return `https://github.com/${GITHUB_REPO}`;
    if (joined === "api user --jq .login") return "kyamada1928";
    if (joined.startsWith("repo view")) {
      return JSON.stringify({ nameWithOwner: GITHUB_REPO, viewerPermission: "ADMIN" });
    }
    if (joined === `api repos/${GITHUB_REPO}/issues/${ISSUE_NUMBER}`) {
      return JSON.stringify({
        number: ISSUE_NUMBER,
        state: "open",
        labels: labels.map((name) => ({ name })),
        body: "Implement the thing.",
      });
    }
    if (joined === `api repos/${GITHUB_REPO} --jq .permissions`) return JSON.stringify({ push: true, admin: true });
    if (args[0] === "for-each-ref") return "";
    if (joined.includes(`repos/${GITHUB_REPO}/branches/`)) throw new Error("gh: Not Found (HTTP 404)");
    if (joined.includes(`repos/${GITHUB_REPO}/pulls?`)) return "[]";
    throw new Error(`Unexpected command: ${command} ${joined}`);
  };

  return {
    stateRoot,
    repoPath,
    stdout,
    stderr,
    deps: {
      env: {
        NODE_ENV: "test",
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: mapFile,
        AGENT_KIT_ALLOWED_REPOS: repoPath,
        AGENT_KIT_STATE_ROOT: stateRoot,
      },
      execText,
      gitPreflight: () => ({
        originUrl: `https://github.com/${GITHUB_REPO}`,
        currentBranch: "main",
        defaultBranch: "main",
        ahead: 0,
        behind: 0,
        sourceCommit: "1".repeat(40),
      }),
      installSignalHandlers: false,
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("commit runner CLI", () => {
  it("accepts only repo-key, issue, and dry-run", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { parseCommitRunnerArgs } = await import("../scripts/commit-runner/cli.mjs");

    expect(parseCommitRunnerArgs(["--repo-key", "bookshelf", "--issue", "12"])).toEqual({
      repoKey: "bookshelf",
      issueNumber: 12,
      dryRun: false,
    });
    expect(parseCommitRunnerArgs(["--dry-run", "--repo-key", "bookshelf", "--issue", "7"])).toEqual({
      repoKey: "bookshelf",
      issueNumber: 7,
      dryRun: true,
    });
    expect(() => parseCommitRunnerArgs([])).toThrow("Missing required option: --repo-key");
    expect(() => parseCommitRunnerArgs(["--repo-key", "bookshelf"])).toThrow("Missing required option: --issue");
    expect(() => parseCommitRunnerArgs(["bookshelf", "12"])).toThrow("Unexpected positional argument");
  });

  it("refuses options that would let a caller steer the branch, message, or verification", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { parseCommitRunnerArgs } = await import("../scripts/commit-runner/cli.mjs");

    for (const option of ["--branch", "--message", "--commit-message", "--verify", "--command", "--push", "--force"]) {
      expect(() => parseCommitRunnerArgs(["--repo-key", "bookshelf", "--issue", "12", option, "x"])).toThrow(
        `Unsupported option: ${option}`,
      );
    }
    expect(() => parseCommitRunnerArgs(["--repo-key", "bookshelf", "--issue", "0"])).toThrow("Invalid issue number");
  });
});

describe("commit runner contract", () => {
  it("fixes the commit message, the branch, and the lock action", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const constants = await import("../scripts/commit-runner/constants.mjs");

    expect(constants.commitMessage(12)).toBe("feat: implement issue #12");
    expect(constants.implementationBranchName(12)).toBe(BRANCH);
    expect(constants.LOCK_ACTION).toBe("issue-local-commit");
    expect(constants.KILL_SWITCH_ENV).toBe("AGENT_KIT_ENABLE_LOCAL_COMMIT");
    expect(() => constants.commitMessage(0)).toThrow("positive integer");
  });

  itUnix("never spawns a push or a pull request creation", async () => {
    const dir = path.join(root, "scripts", "commit-runner");
    const files = await fs.readdir(dir);
    for (const file of [...files.map((name) => path.join(dir, name)), path.join(root, "scripts/commit-runner.mjs")]) {
      const source = await fs.readFile(file, "utf8");
      expect(source).not.toMatch(/["']push["']/);
      expect(source).not.toMatch(/["']--force["']/);
      expect(source).not.toMatch(/["']--amend["']/);
      expect(source).not.toMatch(/["']pr["']/);
      expect(source).not.toMatch(/["']-A["']/);
    }
  });

  it("keeps the result JSON on an allowlist of primitives and can never report a push", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const result = await import("../scripts/commit-runner/result.mjs");

    const built = result.buildCommitRunnerResult({
      timestamp: "2026-07-28T00:00:00.000Z",
      repoKey: "bookshelf",
      issueNumber: 12,
      result: "committed",
    });
    expect(built.pushed).toBe(false);
    expect(built.worktreePreserved).toBe(true);
    expect(() => result.buildCommitRunnerResult({ worktreePath: "/tmp/x" })).toThrow(
      "Unknown commit runner result field: worktreePath",
    );
    expect(() => result.assertCommitRunnerResult({ ...built, pushed: true })).toThrow("never report a push");
    expect(() => result.buildCommitRunnerResult({ reasonCode: "a\nb" })).toThrow("must be single line");
  });

  it("maps reason codes to the documented exit codes", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { exitCodeForReason } = await import("../scripts/commit-runner/run.mjs");

    expect(exitCodeForReason(null)).toBe(0);
    expect(exitCodeForReason("local-commit-disabled")).toBe(3);
    expect(exitCodeForReason("global-execution-lock-conflict")).toBe(6);
    expect(exitCodeForReason("write-claim-conflict")).toBe(7);
    expect(exitCodeForReason("write-label-configuration-incomplete")).toBe(8);
    expect(exitCodeForReason("commit-failed")).toBe(9);
    expect(exitCodeForReason("claim-update-failed")).toBe(10);
    for (const reason of [
      "preserved-worktree-missing",
      "preserved-worktree-ownership-mismatch",
      "preserved-worktree-head-mismatch",
      "preserved-worktree-drift",
      "preserved-worktree-invalid-state",
      "verification-command-missing",
      "verification-failed",
      "git-identity-missing",
      "branch-already-exists",
    ]) {
      expect(exitCodeForReason(reason)).toBe(11);
    }
  });
});

describe("commit runner kill switch", () => {
  itUnix("refuses a real run without the kill switch and mutates nothing", async () => {
    const harness = await makeRunnerHarness();
    // @ts-expect-error Runtime .mjs entry point is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/commit-runner/run.mjs");

    const exitCode = await main(["--repo-key", "fixture", "--issue", String(ISSUE_NUMBER)], harness.deps);

    expect(exitCode).toBe(3);
    const printed = JSON.parse(harness.stdout[0] ?? "");
    expect(printed).toMatchObject({
      result: "disabled",
      reasonCode: "local-commit-disabled",
      lockAcquired: false,
      branchCreated: false,
      commitCreated: false,
      pushed: false,
    });
    const claim = JSON.parse(
      await fs.readFile(
        path.join(harness.stateRoot, "write-claims", "kyamada1928--BookShelf", "issue-12", "claim.json"),
        "utf8",
      ),
    );
    expect(claim.state).toBe("implemented");
    expect(harness.stderr.join("\n")).not.toContain("AGENT_KIT_ENABLE_LOCAL_COMMIT=");
  });

  itUnix("rejects a kill switch value that is not exactly 1", async () => {
    const harness = await makeRunnerHarness();
    // @ts-expect-error Runtime .mjs entry point is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/commit-runner/run.mjs");

    for (const value of ["", "0", "true", "yes", " 1", "1 ", "11"]) {
      const deps = { ...harness.deps, env: { ...(harness.deps.env as object), AGENT_KIT_ENABLE_LOCAL_COMMIT: value } };
      await expect(main(["--repo-key", "fixture", "--issue", String(ISSUE_NUMBER)], deps)).resolves.toBe(3);
    }
  });

  itUnix("blocks a dry run when the issue is no longer agent:implementing", async () => {
    const harness = await makeRunnerHarness({ labels: ["agent:analyzed"] });
    // @ts-expect-error Runtime .mjs entry point is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/commit-runner/run.mjs");

    const exitCode = await main(
      ["--repo-key", "fixture", "--issue", String(ISSUE_NUMBER), "--dry-run"],
      harness.deps,
    );

    expect(exitCode).toBe(11);
    expect(JSON.parse(harness.stdout[0] ?? "")).toMatchObject({
      dryRun: true,
      eligible: false,
      reasonCode: "issue-state-changed-during-run",
      branchCreated: false,
      commitCreated: false,
    });
  });

  itUnix("blocks a dry run when the write claim is not implemented", async () => {
    const harness = await makeRunnerHarness({ writeClaim: null });
    // @ts-expect-error Runtime .mjs entry point is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/commit-runner/run.mjs");

    const exitCode = await main(
      ["--repo-key", "fixture", "--issue", String(ISSUE_NUMBER), "--dry-run"],
      harness.deps,
    );

    expect(exitCode).toBe(11);
    expect(JSON.parse(harness.stdout[0] ?? "").reasonCode).toBe("preserved-worktree-invalid-state");
  });
});

describe("commit runner handoff validation", () => {
  itUnix("requires a write claim in state implemented", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const handoff = await import("../scripts/commit-runner/handoff.mjs");
    const stateRoot = await makeTempDir("handoff-claim");
    const claimFile = path.join(stateRoot, "write-claims", "kyamada1928--BookShelf", "issue-12", "claim.json");
    const key = { stateRoot, githubRepo: GITHUB_REPO, issueNumber: ISSUE_NUMBER };

    expect(() => handoff.loadImplementedWriteClaim(key)).toThrow("missing or unreadable");

    await writeJson(claimFile, implementedClaim({ state: "implementing", baseCommitSha: undefined }));
    try {
      handoff.loadImplementedWriteClaim(key);
      throw new Error("expected a handoff failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("preserved-worktree-invalid-state");
    }

    await writeJson(claimFile, implementedClaim());
    expect(handoff.loadImplementedWriteClaim(key).runId).toBe(RUN_ID);
  });

  it("only accepts an OPEN issue that is exactly agent:implementing", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { revalidateCommitIssue } = await import("../scripts/commit-runner/handoff.mjs");
    const base = { number: ISSUE_NUMBER, state: "OPEN", labels: ["agent:implementing"], isPullRequest: false };

    expect(revalidateCommitIssue(base, ISSUE_NUMBER).ok).toBe(true);
    expect(revalidateCommitIssue({ ...base, number: 13 }, ISSUE_NUMBER).reasonCode).toBe("issue-identity-mismatch");
    expect(revalidateCommitIssue({ ...base, isPullRequest: true }, ISSUE_NUMBER).reasonCode).toBe(
      "issue-became-pull-request",
    );
    expect(revalidateCommitIssue({ ...base, state: "CLOSED" }, ISSUE_NUMBER).reasonCode).toBe(
      "issue-closed-before-run",
    );
    expect(revalidateCommitIssue({ ...base, labels: ["agent:write-approved"] }, ISSUE_NUMBER).reasonCode).toBe(
      "issue-state-changed-during-run",
    );
    expect(
      revalidateCommitIssue({ ...base, labels: ["agent:implementing", "agent:blocked"] }, ISSUE_NUMBER).reasonCode,
    ).toBe("invalid-agent-label-state");
    expect(
      revalidateCommitIssue({ ...base, labels: ["agent:implementing", "agent:experimental"] }, ISSUE_NUMBER).reasonCode,
    ).toBe("invalid-agent-label-state");
  });

  itUnix("rejects a missing worktree and a symlinked ancestor", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const handoff = await import("../scripts/commit-runner/handoff.mjs");
    const worktreeRoot = await makeTempDir("handoff-root");
    const elsewhere = await makeTempDir("handoff-elsewhere");
    const missing = path.join(worktreeRoot, "acme--widgets", "write", "issue-12", RUN_ID);

    expect(() => handoff.assertNoSymlinkedAncestor(missing, worktreeRoot)).toThrow(/does not exist/);
    expect(() => handoff.assertNoSymlinkedAncestor(path.join(elsewhere, "x"), worktreeRoot)).toThrow(
      /escaped the worktree root/,
    );

    await fs.mkdir(path.join(worktreeRoot, "acme--widgets", "write"), { recursive: true });
    await fs.symlink(elsewhere, path.join(worktreeRoot, "acme--widgets", "write", "issue-12"));
    try {
      handoff.assertNoSymlinkedAncestor(missing, worktreeRoot);
      throw new Error("expected a symlink failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("symlink-escape-detected");
    }
  });

  itUnix("requires the worktree to be registered against the source repository", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const handoff = await import("../scripts/commit-runner/handoff.mjs");
    const repoPath = await makeGitRepo("handoff-source");
    const other = await makeGitRepo("handoff-other");

    try {
      handoff.assertRegisteredWorktree({ repoPath, worktreePath: other });
      throw new Error("expected an ownership failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("preserved-worktree-ownership-mismatch");
    }

    const linked = path.join(await makeTempDir("handoff-linked"), "wt");
    git(["worktree", "add", "--detach", linked, "HEAD"], repoPath);
    expect(handoff.assertRegisteredWorktree({ repoPath, worktreePath: linked })).toBe(true);
  });

  itUnix("requires a configured Git identity", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const handoff = await import("../scripts/commit-runner/handoff.mjs");
    const configured = await makeGitRepo("identity-ok");
    const bare = await makeGitRepo("identity-missing", { identity: false });
    const isolatedHome = await makeTempDir("identity-home");

    expect(handoff.assertGitIdentity({ worktreePath: configured })).toBe(true);
    try {
      handoff.assertGitIdentity({ worktreePath: bare, env: { ...process.env, HOME: isolatedHome, XDG_CONFIG_HOME: isolatedHome } });
      throw new Error("expected an identity failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("git-identity-missing");
    }
  });

  itUnix("blocks a preserved worktree whose HEAD or change set drifted", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const handoff = await import("../scripts/commit-runner/handoff.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { computeChangeSetDigest } = await import("../scripts/write-runner/digest.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");

    const repoPath = await makeGitRepo("drift-source");
    const worktreeRoot = await makeTempDir("drift-root");
    const worktreePath = path.join(worktreeRoot, "kyamada1928--BookShelf", "write", `issue-${ISSUE_NUMBER}`, RUN_ID);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    const baseCommitSha = git(["rev-parse", "HEAD"], repoPath);
    git(["worktree", "add", "--detach", worktreePath, baseCommitSha], repoPath);
    await fs.writeFile(path.join(worktreePath, "added.txt"), "one\n");

    const inspection = inspectWorkspaceChanges({ worktreePath });
    const claim = implementedClaim({
      baseCommitSha,
      changeSetDigest: computeChangeSetDigest(inspection.entries),
      changedFileCount: inspection.changedFileCount,
      addedLines: inspection.addedLines,
      deletedLines: inspection.deletedLines,
    });
    const args = {
      repoPath,
      githubRepo: GITHUB_REPO,
      issueNumber: ISSUE_NUMBER,
      claim,
      env: { ...process.env, AGENT_KIT_WORKTREE_ROOT: worktreeRoot, AGENT_KIT_ALLOWED_REPOS: repoPath },
    };

    const validated = handoff.validateHandoff(args);
    expect(validated.worktreePath).toBe(worktreePath);
    expect(validated.baseCommitSha).toBe(baseCommitSha);

    await fs.writeFile(path.join(worktreePath, "added.txt"), "one\ntwo\n");
    try {
      handoff.validateHandoff(args);
      throw new Error("expected a drift failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("preserved-worktree-drift");
    }

    await fs.writeFile(path.join(worktreePath, "added.txt"), "one\n");
    try {
      handoff.validateHandoff({ ...args, claim: implementedClaim({ ...claim, baseCommitSha: "9".repeat(40) }) });
      throw new Error("expected a head failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("preserved-worktree-head-mismatch");
    }

    await fs.rm(worktreePath, { recursive: true, force: true });
    try {
      handoff.validateHandoff(args);
      throw new Error("expected a missing worktree failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("preserved-worktree-missing");
    }
  });

  itUnix("blocks when the fixed branch or an open pull request already exists", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const handoff = await import("../scripts/commit-runner/handoff.mjs");
    const repoPath = await makeGitRepo("branch-conflict");

    const execText: ExecText = (_command, args) => {
      if (args[0] === "for-each-ref") return "";
      if (args.join(" ").includes("/branches/")) throw new Error("gh: Not Found (HTTP 404)");
      return "[]";
    };
    expect(
      handoff.assertBranchIsAvailable({ repoPath, githubRepo: GITHUB_REPO, branchName: BRANCH, execText }),
    ).toBe(true);

    git(["branch", BRANCH], repoPath);
    try {
      handoff.assertBranchIsAvailable({
        repoPath,
        githubRepo: GITHUB_REPO,
        branchName: BRANCH,
        execText: (command: string, args: string[]) =>
          args[0] === "for-each-ref"
            ? git(["for-each-ref", "--format=%(refname)", args[1] ?? ""], repoPath)
            : execText(command, args),
      });
      throw new Error("expected a branch conflict");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("branch-already-exists");
    }

    try {
      handoff.assertBranchIsAvailable({
        repoPath,
        githubRepo: GITHUB_REPO,
        branchName: BRANCH,
        execText: (command: string, args: string[]) =>
          args.join(" ").includes("/pulls?") ? '[{"number":7}]' : execText(command, args),
      });
      throw new Error("expected an open pull request conflict");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("open-pr-already-exists");
    }
  });
});

describe("commit runner verification contract", () => {
  async function makeWorktree(config: string | null): Promise<string> {
    const dir = await makeTempDir("verification");
    if (config !== null) await fs.writeFile(path.join(dir, ".agent-kit.yml"), config);
    return dir;
  }

  itUnix("blocks when no structured verification command is configured", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationCommands } = await import("../scripts/commit-runner/verification.mjs");

    const cases = [
      null,
      "schemaVersion: 1\n",
      "verificationCommands: []\n",
      // Free-form shell command lines are deliberately not a verification contract.
      "commands:\n  test: npm test && echo done\n",
    ];
    for (const config of cases) {
      const worktree = await makeWorktree(config);
      try {
        loadVerificationCommands(worktree);
        throw new Error(`expected a missing verification failure for ${String(config)}`);
      } catch (error) {
        expect((error as { reasonCode?: string }).reasonCode).toBe("verification-command-missing");
      }
    }
  });

  itUnix("accepts allowlisted argv and worktree-local executable paths and rejects everything else", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationCommands } = await import("../scripts/commit-runner/verification.mjs");

    const ok = await makeWorktree(
      ["verificationCommands:", "  - id: unit", "    argv:", "      - node", "      - --version", ""].join("\n"),
    );
    expect(loadVerificationCommands(ok)).toEqual([{ id: "unit", argv: ["node", "--version"] }]);

    const localScript = await makeWorktree(
      ["verificationCommands:", "  - id: local", "    argv:", "      - ./verify.sh", ""].join("\n"),
    );
    await fs.writeFile(path.join(localScript, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(loadVerificationCommands(localScript)).toEqual([{ id: "local", argv: ["./verify.sh"] }]);

    const rejected = [
      ["  - id: shell", "    argv:", "      - /bin/sh", "      - -c", "      - rm -rf /"],
      ["  - id: relative", "    argv:", "      - scripts/run.sh"],
      ["  - id: curl", "    argv:", "      - curl"],
      ["  - id: empty", "    argv: []"],
      ["  - id: bad id!", "    argv:", "      - node"],
      ["  - id: extra", "    argv:", "      - node", "    cwd: /tmp"],
      ["  - id: notmapping"],
    ];
    for (const entry of rejected) {
      const worktree = await makeWorktree(["verificationCommands:", ...entry, ""].join("\n"));
      try {
        loadVerificationCommands(worktree);
        throw new Error(`expected a rejection for ${entry.join(" ")}`);
      } catch (error) {
        expect((error as { reasonCode?: string }).reasonCode).toBe("verification-command-missing");
      }
    }

    const tooMany = await makeWorktree(
      [
        "verificationCommands:",
        ...Array.from({ length: 9 }, (_value, index) => `  - id: c${index}\n    argv:\n      - node`),
        "",
      ].join("\n"),
    );
    expect(() => loadVerificationCommands(tooMany)).toThrow("too many entries");
  });

  itUnix("rejects relative verification executables that escape or are not executable files", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationCommands } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeWorktree(["verificationCommands:", "  - id: local", "    argv:", "      - ./verify.sh", ""].join("\n"));
    await fs.writeFile(path.join(worktree, "plain.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    await fs.symlink("/bin/sh", path.join(worktree, "verify.sh"));
    expect(() => loadVerificationCommands(worktree)).toThrow("inside the worktree");

    await fs.rm(path.join(worktree, "verify.sh"));
    await fs.rename(path.join(worktree, "plain.sh"), path.join(worktree, "verify.sh"));
    expect(() => loadVerificationCommands(worktree)).toThrow("must be executable");

    await fs.rm(path.join(worktree, "verify.sh"));
    await fs.mkdir(path.join(worktree, "verify.sh"));
    expect(() => loadVerificationCommands(worktree)).toThrow("regular file");
  });

  itUnix("accepts an absolute executable only when it lives inside the worktree", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { assertAllowedExecutable } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeTempDir("verification-abs");
    const inside = path.join(worktree, "tool");
    await fs.writeFile(inside, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    expect(assertAllowedExecutable(inside, worktree)).toBe(inside);
    expect(() => assertAllowedExecutable("/bin/sh", worktree)).toThrow("must be inside the worktree");
    expect(() => assertAllowedExecutable(path.join(worktree, "absent"), worktree)).toThrow("does not exist");
  });

  itUnix("passes a minimal environment and reports only id, exit code, and pass", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const verification = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeTempDir("verification-run");
    await fs.writeFile(
      path.join(worktree, "probe.mjs"),
      [
        'import fs from "node:fs";',
        'fs.writeFileSync("env.json", JSON.stringify(process.env));',
        'process.stdout.write("secret-output-must-not-be-returned");',
        `process.exit(Number(process.env.PROBE_EXIT ?? 0));`,
        "",
      ].join("\n"),
    );

    const env = { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_TOKEN: "t0ken", PROBE_EXIT: "3" };
    const overlay = verification.verificationEnv(env);
    expect(overlay).toMatchObject({ GIT_TERMINAL_PROMPT: "0" });
    expect(overlay.GITHUB_TOKEN).toBeUndefined();

    const results = await verification.runVerificationCommands({
      worktreePath: worktree,
      commands: [{ id: "probe", argv: ["node", "probe.mjs"] }],
      env,
    });
    expect(results).toMatchObject([{ id: "probe", exitCode: 0, passed: true, terminationKind: "exit-zero", timedOut: false }]);
    expect(JSON.stringify(results)).not.toContain("secret-output");

    const captured = JSON.parse(await fs.readFile(path.join(worktree, "env.json"), "utf8"));
    expect(captured.GITHUB_TOKEN).toBeUndefined();
    expect(captured.PROBE_EXIT).toBeUndefined();
    expect(captured.GIT_TERMINAL_PROMPT).toBe("0");
  });

  itUnix("fails on the first non-zero verification command", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runVerificationCommands } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeTempDir("verification-fail");
    await fs.writeFile(path.join(worktree, "fail.mjs"), "process.exit(2);\n");
    await fs.writeFile(path.join(worktree, "never.mjs"), 'import fs from "node:fs";\nfs.writeFileSync("ran", "1");\n');

    try {
      await runVerificationCommands({
        worktreePath: worktree,
        commands: [
          { id: "first", argv: ["node", "fail.mjs"] },
          { id: "second", argv: ["node", "never.mjs"] },
        ],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      throw new Error("expected a verification failure");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("verification-failed");
      expect((error as { verificationResults?: unknown[] }).verificationResults).toMatchObject([
        { id: "first", exitCode: 2, passed: false, terminationKind: "exit-nonzero", timedOut: false },
      ]);
    }
    expect(fsSync.existsSync(path.join(worktree, "ran"))).toBe(false);
  });

  itUnix("prepares a tracked Python verification environment before running verification", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationEnvironment, prepareVerificationEnvironment } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeGitRepo("python-verification-env");
    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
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
    await fs.writeFile(path.join(worktree, "requirements-dev.txt"), "jsonschema>=4.23,<5\npytest>=8,<9\n");
    await fs.writeFile(path.join(worktree, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    git(["add", ".agent-kit.yml", "requirements-dev.txt", "verify.sh"], worktree);
    git(["commit", "-qm", "verification config"], worktree);

    const calls: { command: string; args: string[]; options: { cwd?: string; shell?: boolean } }[] = [];
    const fakeSpawn = (command: string, args: string[], options: { cwd?: string; shell?: boolean }) => {
      calls.push({ command, args, options });
      if (command === "python3" && args.join(" ") === "-m venv .venv") {
        fsSync.mkdirSync(path.join(worktree, ".venv", "bin"), { recursive: true });
        fsSync.writeFileSync(path.join(worktree, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: () => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    };

    const config = loadVerificationEnvironment(worktree);
    const result = await prepareVerificationEnvironment({ worktreePath: worktree, config, env: { PATH: process.env.PATH, HOME: process.env.HOME }, spawn: fakeSpawn });

    expect(result).toMatchObject({ prepared: true, kind: "python-venv", dependencySource: "requirements-dev.txt" });
    expect(calls.map((call) => [call.command, ...call.args])).toEqual([
      ["python3", "-m", "venv", ".venv"],
      ["./.venv/bin/python", "-m", "pip", "install", "--disable-pip-version-check", "-r", "requirements-dev.txt"],
    ]);
    expect(calls.every((call) => call.options.cwd === worktree && call.options.shell === false)).toBe(true);
  });

  itUnix("binds trusted verification commands to the managed Python venv interpreter", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationCommands, prepareVerificationEnvironment, runVerificationCommands } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeGitRepo("python-verification-env-binding");
    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
      [
        "verificationEnvironment:",
        "  python:",
        "    type: venv",
        "    requirements: requirements-dev.txt",
        "verificationCommands:",
        "  - id: interpreter",
        "    argv:",
        "      - python",
        "      - -c",
        "      - import sys; print(sys.executable)",
        "",
      ].join("\n"),
    );
    await fs.writeFile(path.join(worktree, "requirements-dev.txt"), "pytest>=8,<9\n");
    git(["add", ".agent-kit.yml", "requirements-dev.txt"], worktree);
    git(["commit", "-qm", "tracked deps"], worktree);

    const venvBin = path.join(worktree, ".venv", "bin");
    const calls: { command: string; env: NodeJS.ProcessEnv | undefined }[] = [];
    const fakeSpawn = (command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ command, env: options.env });
      if (command === "python3") {
        fsSync.mkdirSync(venvBin, { recursive: true });
        fsSync.writeFileSync(path.join(venvBin, "python"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    };

    await prepareVerificationEnvironment({ worktreePath: worktree, env: { PATH: process.env.PATH, HOME: process.env.HOME }, spawn: fakeSpawn });
    await runVerificationCommands({
      worktreePath: worktree,
      commands: loadVerificationCommands(worktree),
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      spawn: fakeSpawn,
    });

    const verificationCall = calls.find((call) => call.command === "python");
    expect(verificationCall?.env?.VIRTUAL_ENV).toBe(path.join(worktree, ".venv"));
    expect(verificationCall?.env?.PATH?.split(path.delimiter)[0]).toBe(venvBin);
  });

  itUnix("fails closed instead of running verification with system Python when declared venv is missing", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationCommands, runVerificationCommands } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeGitRepo("python-verification-env-missing-venv");
    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
      [
        "verificationEnvironment:",
        "  python:",
        "    type: venv",
        "    requirements: requirements-dev.txt",
        "verificationCommands:",
        "  - id: interpreter",
        "    argv:",
        "      - python",
        "      - -m",
        "      - pytest",
        "",
      ].join("\n"),
    );
    await fs.writeFile(path.join(worktree, "requirements-dev.txt"), "pytest>=8,<9\n");
    git(["add", ".agent-kit.yml", "requirements-dev.txt"], worktree);
    git(["commit", "-qm", "tracked deps"], worktree);
    const calls: string[] = [];
    const fakeSpawn = (command: string) => {
      calls.push(command);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    };

    await expect(
      runVerificationCommands({
        worktreePath: worktree,
        commands: loadVerificationCommands(worktree),
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        spawn: fakeSpawn,
      }),
    ).rejects.toMatchObject({ reasonCode: "verification-environment-missing" });
    expect(calls).toEqual([]);
  });

  itUnix("fails closed when Python verification environment dependencies are not tracked", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationEnvironment } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeGitRepo("python-verification-env-missing");
    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
      [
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
    await fs.writeFile(path.join(worktree, "requirements-dev.txt"), "pytest>=8,<9\n");

    expect(() => loadVerificationEnvironment(worktree)).toThrow("must be tracked");
  });

  itUnix("rejects Python verification environment path escape and symlinked venv roots", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationEnvironment, prepareVerificationEnvironment } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeGitRepo("python-verification-env-escape");
    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
      [
        "verificationEnvironment:",
        "  python:",
        "    type: venv",
        "    requirements: ../requirements-dev.txt",
        "verificationCommands:",
        "  - id: verify",
        "    argv:",
        "      - ./verify.sh",
        "",
      ].join("\n"),
    );
    expect(() => loadVerificationEnvironment(worktree)).toThrow("repository-relative");

    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
      [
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
    await fs.writeFile(path.join(worktree, "requirements-dev.txt"), "pytest>=8,<9\n");
    git(["add", ".agent-kit.yml", "requirements-dev.txt"], worktree);
    git(["commit", "-qm", "tracked deps"], worktree);
    await fs.symlink("/tmp", path.join(worktree, ".venv"));
    await expect(prepareVerificationEnvironment({ worktreePath: worktree, config: loadVerificationEnvironment(worktree) })).rejects.toMatchObject({
      reasonCode: "verification-environment-missing",
    });
  });

  itUnix("allows generated venv internal python symlinks without allowing venv root symlinks", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadVerificationEnvironment, prepareVerificationEnvironment } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeGitRepo("python-verification-env-python-symlink");
    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
      [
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
    await fs.writeFile(path.join(worktree, "requirements-dev.txt"), "pytest>=8,<9\n");
    git(["add", ".agent-kit.yml", "requirements-dev.txt"], worktree);
    git(["commit", "-qm", "tracked deps"], worktree);
    await fs.mkdir(path.join(worktree, ".venv", "bin"), { recursive: true });
    await fs.symlink("/usr/bin/python3", path.join(worktree, ".venv", "bin", "python"));

    const calls: string[][] = [];
    const fakeSpawn = (command: string, args: string[]) => {
      calls.push([command, ...args]);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    };

    await expect(prepareVerificationEnvironment({ worktreePath: worktree, config: loadVerificationEnvironment(worktree), spawn: fakeSpawn })).resolves.toMatchObject({
      prepared: true,
    });
    expect(calls).toEqual([["./.venv/bin/python", "-m", "pip", "install", "--disable-pip-version-check", "-r", "requirements-dev.txt"]]);
  });

  itUnix("drains very large stdout and stderr without killing an exit-zero verification", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runVerificationCommands, VERIFICATION_RETAINED_OUTPUT_MAX_BYTES } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeTempDir("verification-large-output");
    await fs.writeFile(
      path.join(worktree, "large-output.mjs"),
      [
        "const chunk = 'x'.repeat(1024 * 1024);",
        "for (let i = 0; i < 40; i++) process.stdout.write(chunk);",
        "for (let i = 0; i < 40; i++) process.stderr.write(chunk);",
        "process.exit(0);",
        "",
      ].join("\n"),
    );

    const results = await runVerificationCommands({
      worktreePath: worktree,
      commands: [{ id: "large", argv: ["node", "large-output.mjs"] }],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      retainedOutputMaxBytes: 1024,
    });

    expect(results).toMatchObject([
      {
        id: "large",
        exitCode: 0,
        passed: true,
        terminationKind: "exit-zero",
        outputTruncated: true,
        timedOut: false,
      },
    ]);
    expect(results[0]?.retainedOutputBytes).toBeLessThanOrEqual(1024);
    expect(VERIFICATION_RETAINED_OUTPUT_MAX_BYTES).toBe(32 * 1024 * 1024);
    expect(JSON.stringify(results)).not.toContain("xxxxx");
  });

  itUnix("classifies real timeout, signal, and spawn failure from async verification execution", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runVerificationCommands } = await import("../scripts/commit-runner/verification.mjs");
    const worktree = await makeTempDir("verification-async-failures");
    await fs.writeFile(path.join(worktree, "hang.mjs"), "setTimeout(() => {}, 60_000);\n");
    await fs.writeFile(path.join(worktree, "signal.mjs"), "process.kill(process.pid, 'SIGTERM');\n");

    await expect(
      runVerificationCommands({
        worktreePath: worktree,
        commands: [{ id: "timeout", argv: ["node", "hang.mjs"] }],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        commandTimeoutMs: 50,
        totalTimeoutMs: 500,
      }),
    ).rejects.toMatchObject({
      reasonCode: "verification-failed",
      verificationResults: [{ id: "timeout", passed: false, terminationKind: "timeout", timedOut: true }],
    });

    await expect(
      runVerificationCommands({
        worktreePath: worktree,
        commands: [{ id: "signal", argv: ["node", "signal.mjs"] }],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      }),
    ).rejects.toMatchObject({
      reasonCode: "verification-failed",
      verificationResults: [{ id: "signal", passed: false, terminationKind: "signal", signal: "SIGTERM" }],
    });

    await expect(
      runVerificationCommands({
        worktreePath: worktree,
        commands: [{ id: "spawn", argv: ["node-missing-for-verification", "--version"] }],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      }),
    ).rejects.toMatchObject({
      reasonCode: "verification-failed",
      verificationResults: [{ id: "spawn", passed: false, terminationKind: "spawn-failed", exitCode: null }],
    });
  });
});

describe("commit runner branch and commit", () => {
  async function makePreservedWorktree(prefix: string): Promise<{
    repoPath: string;
    worktreePath: string;
    baseCommitSha: string;
    digest: string;
    entries: { path: string }[];
    inspection: { changedFileCount: number; addedLines: number; deletedLines: number };
  }> {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { computeChangeSetDigest } = await import("../scripts/write-runner/digest.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");

    const repoPath = await makeGitRepo(prefix);
    const worktreePath = path.join(await makeTempDir(`${prefix}-wt`), "preserved");
    const baseCommitSha = git(["rev-parse", "HEAD"], repoPath);
    git(["worktree", "add", "--detach", worktreePath, baseCommitSha], repoPath);
    await fs.writeFile(path.join(worktreePath, "README.md"), "# fixture\nchanged\n");
    await fs.writeFile(path.join(worktreePath, "created.txt"), "new\n");
    const inspection = inspectWorkspaceChanges({ worktreePath });
    return {
      repoPath,
      worktreePath,
      baseCommitSha,
      digest: computeChangeSetDigest(inspection.entries),
      entries: inspection.entries,
      inspection,
    };
  }

  itUnix("creates the fixed branch without moving HEAD or the change set", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { createImplementationBranch } = await import("../scripts/commit-runner/branch.mjs");
    const fixture = await makePreservedWorktree("branch");

    const created = createImplementationBranch({
      worktreePath: fixture.worktreePath,
      issueNumber: ISSUE_NUMBER,
      baseCommitSha: fixture.baseCommitSha,
      defaultBranch: "main",
      expectedDigest: fixture.digest,
    });

    expect(created.branchName).toBe(BRANCH);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"], fixture.worktreePath)).toBe(BRANCH);
    expect(git(["rev-parse", "HEAD"], fixture.worktreePath)).toBe(fixture.baseCommitSha);
    expect(git(["status", "--porcelain"], fixture.worktreePath)).not.toBe("");
  });

  itUnix("refuses to create a branch that is the default branch", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { createImplementationBranch } = await import("../scripts/commit-runner/branch.mjs");
    const fixture = await makePreservedWorktree("branch-default");

    try {
      createImplementationBranch({
        worktreePath: fixture.worktreePath,
        issueNumber: ISSUE_NUMBER,
        baseCommitSha: fixture.baseCommitSha,
        defaultBranch: BRANCH,
        expectedDigest: fixture.digest,
      });
      throw new Error("expected a default branch refusal");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("default-branch-mismatch");
    }
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"], fixture.worktreePath)).toBe("HEAD");
  });

  itUnix("commits only the verified change set with the fixed message and base parent", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { createImplementationBranch } = await import("../scripts/commit-runner/branch.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { commitChangeSet } = await import("../scripts/commit-runner/commit.mjs");
    const fixture = await makePreservedWorktree("commit");

    createImplementationBranch({
      worktreePath: fixture.worktreePath,
      issueNumber: ISSUE_NUMBER,
      baseCommitSha: fixture.baseCommitSha,
      defaultBranch: "main",
      expectedDigest: fixture.digest,
    });
    const commit = commitChangeSet({
      worktreePath: fixture.worktreePath,
      issueNumber: ISSUE_NUMBER,
      branchName: BRANCH,
      baseCommitSha: fixture.baseCommitSha,
      entries: fixture.entries,
      expectedDigest: fixture.digest,
    });

    expect(commit.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(commit.message).toBe(`feat: implement issue #${ISSUE_NUMBER}`);
    expect(git(["log", "-1", "--format=%B"], fixture.worktreePath)).toBe(`feat: implement issue #${ISSUE_NUMBER}`);
    expect(git(["rev-parse", "HEAD^"], fixture.worktreePath)).toBe(fixture.baseCommitSha);
    expect(git(["rev-list", "--count", "HEAD"], fixture.worktreePath)).toBe("2");
    expect(git(["status", "--porcelain"], fixture.worktreePath)).toBe("");
    // The source repository checkout is untouched: only the linked worktree moved.
    expect(git(["rev-parse", "HEAD"], fixture.repoPath)).toBe(fixture.baseCommitSha);
  });

  itUnix("refuses to stage a path that appeared after inspection", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { commitChangeSet } = await import("../scripts/commit-runner/commit.mjs");
    const fixture = await makePreservedWorktree("commit-drift");
    await fs.writeFile(path.join(fixture.worktreePath, "sneaked.txt"), "late\n");

    try {
      commitChangeSet({
        worktreePath: fixture.worktreePath,
        issueNumber: ISSUE_NUMBER,
        branchName: BRANCH,
        baseCommitSha: fixture.baseCommitSha,
        entries: fixture.entries,
        expectedDigest: fixture.digest,
      });
      throw new Error("expected a drift refusal");
    } catch (error) {
      expect((error as { reasonCode?: string }).reasonCode).toBe("preserved-worktree-drift");
    }
    expect(git(["rev-list", "--count", "HEAD"], fixture.worktreePath)).toBe("1");
  });
});
