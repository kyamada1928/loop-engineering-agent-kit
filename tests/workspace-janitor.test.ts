import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function importJanitor() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/workspace-janitor/janitor.mjs");
}

async function importRootResolver() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-runtime/worktree-root.mjs");
}

async function importClaim() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/write-runner/claim.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-janitor-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function initRepo(base: string, name = "repo") {
  const repo = path.join(base, name);
  await fs.mkdir(repo, { recursive: true });
  git(repo, ["init", "--initial-branch", "main"]);
  git(repo, ["config", "user.name", "Agent Kit Test"]);
  git(repo, ["config", "user.email", "agent-kit@example.invalid"]);
  await fs.writeFile(path.join(repo, "README.md"), "# repo\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "init"]);
  return repo;
}

async function addWorktree(repo: string, worktree: string) {
  await fs.mkdir(path.dirname(worktree), { recursive: true });
  git(repo, ["worktree", "add", "--detach", worktree, "HEAD"]);
  return worktree;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("workspace janitor", () => {
  it("resolves the Fleet production worktree root from trusted runtime config before legacy env/defaults", async () => {
    const { resolveFleetProductionWorktreeRoot } = await importRootResolver();
    const base = await makeTempDir("root-contract");
    const configRoot = path.join(base, ".local", "share", "koki-agent-kit", "worktrees");
    const legacyEnvRoot = path.join(base, ".openclaw", "agent-kit-worktrees");
    const legacyDefaultRoot = path.join(base, "workplaces", ".worktrees");
    await fs.mkdir(path.dirname(configRoot), { recursive: true });
    await fs.mkdir(path.dirname(legacyEnvRoot), { recursive: true });
    await fs.mkdir(path.dirname(legacyDefaultRoot), { recursive: true });
    const targetRoot = path.join(base, "target-root");
    const symlinkRoot = path.join(base, "symlink-root");
    await fs.mkdir(targetRoot, { recursive: true });
    await fs.symlink(targetRoot, symlinkRoot);
    const configPath = path.join(base, "fleet-scanner.json");
    await fs.writeFile(
      configPath,
      `${JSON.stringify({
        schemaVersion: 1,
        repoMapFile: path.join(base, "repo-map.json"),
        allowedRepos: [path.join(base, "Repo")],
        worktreeRoot: configRoot,
        stateRoot: path.join(base, "state"),
      })}\n`,
    );

    expect(
      resolveFleetProductionWorktreeRoot({
        configPath,
        env: { AGENT_KIT_WORKTREE_ROOT: legacyEnvRoot },
        defaultRoot: legacyDefaultRoot,
      }),
    ).toBe(configRoot);
    expect(
      resolveFleetProductionWorktreeRoot({
        configPath: null,
        env: { AGENT_KIT_WORKTREE_ROOT: legacyEnvRoot },
        defaultRoot: legacyDefaultRoot,
      }),
    ).toBe(legacyEnvRoot);
    expect(resolveFleetProductionWorktreeRoot({ configPath: null, env: {}, defaultRoot: legacyDefaultRoot })).toBe(legacyDefaultRoot);
    expect(() => resolveFleetProductionWorktreeRoot({ configPath: null, env: {}, defaultRoot: symlinkRoot })).toThrow(/must not be a symlink/);
  });

  it("preserves canonical, dirty, untracked, open PR, active claim, active lock, unknown, symlink escape, and unknown repo worktrees", async () => {
    const { evaluateCleanupCandidate } = await importJanitor();
    const root = await makeTempDir("eval");
    const trustedRoot = path.join(root, ".worktrees");
    const canonical = path.join(root, "Repo");
    const managed = path.join(trustedRoot, "repo", "issue-1", "run-1");
    const base = {
      path: managed,
      canonicalPath: canonical,
      trustedWorktreeRoot: trustedRoot,
      managed: true,
      gitWorktree: true,
      clean: true,
      untracked: false,
      operationInProgress: false,
      activeClaim: false,
      activeLock: false,
      processInUse: false,
      taskTerminal: true,
      prState: "MERGED",
      trustedRepository: true,
      pathDrift: false,
      symlinkEscape: false,
    };
    expect(evaluateCleanupCandidate({ ...base, path: canonical })).toMatchObject({ action: "CANONICAL", safe: false });
    expect(evaluateCleanupCandidate({ ...base, clean: false })).toMatchObject({ action: "PRESERVE_DIRTY" });
    expect(evaluateCleanupCandidate({ ...base, untracked: true })).toMatchObject({ action: "PRESERVE_DIRTY" });
    expect(evaluateCleanupCandidate({ ...base, prState: "OPEN" })).toMatchObject({ action: "PRESERVE_OPEN_PR" });
    expect(evaluateCleanupCandidate({ ...base, activeClaim: true })).toMatchObject({ action: "PRESERVE_ACTIVE_CLAIM" });
    expect(evaluateCleanupCandidate({ ...base, activeLock: true })).toMatchObject({ action: "PRESERVE_ACTIVE_LOCK" });
    expect(evaluateCleanupCandidate({ ...base, prState: null })).toMatchObject({ action: "PRESERVE_UNKNOWN" });
    expect(evaluateCleanupCandidate({ ...base, symlinkEscape: true })).toMatchObject({ action: "PRESERVE_UNKNOWN" });
    expect(evaluateCleanupCandidate({ ...base, trustedRepository: false })).toMatchObject({ action: "PRESERVE_UNKNOWN" });
    expect(evaluateCleanupCandidate(base)).toMatchObject({ action: "SAFE_REMOVE", safe: true });
  });

  it("keeps developer .worktrees layout and detects legacy managed worktree names without trusting arbitrary directories", async () => {
    const { defaultWorkspaceWorktreeRoot, isManagedWorktreePath } = await importJanitor();
    expect(defaultWorkspaceWorktreeRoot("/Users/example/workplaces")).toBe("/Users/example/workplaces/.worktrees");
    expect(isManagedWorktreePath("/Users/example/workplaces/.worktrees/koki-agent-kit/issue-1/run", "/Users/example/workplaces/.worktrees")).toBe(true);
    expect(isManagedWorktreePath("/Users/example/workplaces/koki-agent-kit-m11e", "/Users/example/workplaces/.worktrees")).toBe(true);
    expect(isManagedWorktreePath("/Users/example/workplaces/BookShelf", "/Users/example/workplaces/.worktrees")).toBe(false);
  });

  it("dry-run performs no mutation and apply removes only clean terminal managed worktrees without force/reset/clean/rm", async () => {
    const { runWorkspaceJanitor } = await importJanitor();
    const base = await makeTempDir("apply");
    const repo = await initRepo(base, "Repo");
    const worktreeRoot = path.join(base, ".worktrees");
    const removable = await addWorktree(repo, path.join(worktreeRoot, "repo", "issue-1", "run-clean"));
    const dirty = await addWorktree(repo, path.join(worktreeRoot, "repo", "issue-2", "run-dirty"));
    await fs.writeFile(path.join(dirty, "dirty.txt"), "dirty\n");
    const commands: string[][] = [];
    const dry = runWorkspaceJanitor({
      dryRun: true,
      trustedWorktreeRoot: worktreeRoot,
      canonicalRepositories: [{ repoKey: "repo", path: repo, githubRepo: "kyamada1928/Repo" }],
      taskStates: new Map([
        [removable, { terminal: true, prState: "MERGED" }],
        [dirty, { terminal: true, prState: "MERGED" }],
      ]),
      execGit: (cwd: string, args: string[]) => {
        commands.push(args);
        return git(cwd, args);
      },
    });
    expect(dry.summary).toMatchObject({ safeRemovable: 1, preservedDirty: 1, removed: 0 });
    expect(fsSync.existsSync(removable)).toBe(true);

    const applied = runWorkspaceJanitor({
      dryRun: false,
      trustedWorktreeRoot: worktreeRoot,
      canonicalRepositories: [{ repoKey: "repo", path: repo, githubRepo: "kyamada1928/Repo" }],
      taskStates: new Map([
        [removable, { terminal: true, prState: "MERGED" }],
        [dirty, { terminal: true, prState: "MERGED" }],
      ]),
      execGit: (cwd: string, args: string[]) => {
        commands.push(args);
        return git(cwd, args);
      },
    });
    expect(applied.summary).toMatchObject({ removed: 1, preservedDirty: 1 });
    expect(fsSync.existsSync(removable)).toBe(false);
    expect(fsSync.existsSync(dirty)).toBe(true);
    expect(commands.some((args) => args[0] === "worktree" && args[1] === "remove")).toBe(true);
    expect(commands.some((args) => args[0] === "worktree" && args[1] === "prune")).toBe(true);
    expect(commands.flat()).not.toContain("--force");
    expect(commands.some((args) => args[0] === "reset")).toBe(false);
    expect(commands.some((args) => args[0] === "clean")).toBe(false);
    expect(commands.some((args) => args[0] === "rm")).toBe(false);
  });

  it("is idempotent when a worktree is already removed and preserves remove failures", async () => {
    const { runWorkspaceJanitor } = await importJanitor();
    const base = await makeTempDir("idempotent");
    const repo = await initRepo(base, "Repo");
    const worktreeRoot = path.join(base, ".worktrees");
    const removed = path.join(worktreeRoot, "repo", "issue-1", "already-gone");
    const result = runWorkspaceJanitor({
      dryRun: false,
      trustedWorktreeRoot: worktreeRoot,
      canonicalRepositories: [{ repoKey: "repo", path: repo, githubRepo: "kyamada1928/Repo" }],
      extraWorktreeRecords: [{ path: removed, canonicalPath: repo, missing: true }],
      taskStates: new Map([[removed, { terminal: true, prState: "MERGED" }]]),
      execGit: (cwd: string, args: string[]) => git(cwd, args),
    });
    expect(result.results[0]).toMatchObject({ action: "PRESERVE_UNKNOWN" });
  });

  it("supports terminal cleanup hook and periodic janitor rate limiting", async () => {
    const { terminalCleanupHook, shouldRunPeriodicJanitor } = await importJanitor();
    const calls: string[] = [];
    const cleaned = terminalCleanupHook({
      claim: { state: "merged", cleanupStatus: "pending" },
      cleanup: () => {
        calls.push("cleanup");
        return { action: "SAFE_REMOVE", cleanupStatus: "removed" };
      },
    });
    expect(cleaned).toMatchObject({ cleanupStatus: "removed", terminalCleanupAttempted: true });
    expect(calls).toEqual(["cleanup"]);
    expect(terminalCleanupHook({ claim: { state: "pr-open" }, cleanup: () => ({}) })).toMatchObject({
      cleanupStatus: "skipped",
    });
    expect(shouldRunPeriodicJanitor({ now: "2026-07-30T00:00:00.000Z", lastJanitorAt: null })).toBe(true);
    expect(
      shouldRunPeriodicJanitor({
        now: "2026-07-30T12:00:00.000Z",
        lastJanitorAt: "2026-07-30T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      shouldRunPeriodicJanitor({
        now: "2026-07-31T00:00:01.000Z",
        lastJanitorAt: "2026-07-30T00:00:00.000Z",
      }),
    ).toBe(true);
  });

  it("classifies OPEN agent:done issues with merged PR and merged claim as terminal cleanup candidates", async () => {
    const { buildTerminalTaskStatesFromClaims, runWorkspaceJanitor } = await importJanitor();
    const { writeClaimPath } = await importClaim();
    const base = await makeTempDir("terminal-open-done");
    const repo = await initRepo(base, "BookShelf");
    const worktreeRoot = path.join(base, ".worktrees");
    const stateRoot = path.join(base, "state");
    const runId = "2026-07-30T03-55-16-850Z-86367-3f1a29ec";
    const worktree = await addWorktree(repo, path.join(worktreeRoot, "kyamada1928--BookShelf", "write", "issue-21", runId));
    const claimDir = writeClaimPath(stateRoot, "kyamada1928", "BookShelf", 21);
    await fs.mkdir(claimDir, { recursive: true });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          pid: 1234,
          createdAt: "2026-07-30T03:55:16.850Z",
          repositoryOwner: "kyamada1928",
          repositoryName: "BookShelf",
          issueNumber: 21,
          state: "merged",
          baseCommitSha: "1".repeat(40),
          codexExitCode: 0,
          changeSetDigest: "2".repeat(64),
          branchName: "agent/issue-21-implementation",
          commitSha: "3".repeat(40),
          pullRequestNumber: 22,
          mergedCommitSha: "4".repeat(40),
          mergedAt: "2026-07-30T08:54:57.000Z",
          expectedReviewedHeadSha: "3".repeat(40),
          mergeMethod: "merge",
          cleanupStatus: "pending",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const taskStates = buildTerminalTaskStatesFromClaims({
      stateRoot,
      worktreeRoot,
      repositories: [{ repoKey: "bookshelf", path: repo, githubRepo: "kyamada1928/BookShelf" }],
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:done" }] }),
      getPullRequest: () => ({ state: "MERGED", headRefOid: "3".repeat(40) }),
      activeProcesses: () => false,
    });
    expect(taskStates.get(worktree)).toMatchObject({ terminal: true, prState: "MERGED" });

    const dry = runWorkspaceJanitor({
      dryRun: true,
      trustedWorktreeRoot: worktreeRoot,
      canonicalRepositories: [{ repoKey: "bookshelf", path: repo, githubRepo: "kyamada1928/BookShelf" }],
      taskStates,
      execGit: (cwd: string, args: string[]) => git(cwd, args),
    });
    expect(dry.results[0]).toMatchObject({ action: "SAFE_REMOVE" });
  });

  it("preserves superseded unsafe and non-terminal task evidence", async () => {
    const { buildTerminalTaskStatesFromClaims } = await importJanitor();
    const { writeClaimPath } = await importClaim();
    const base = await makeTempDir("terminal-preserve");
    const repo = await initRepo(base, "idea-foundry");
    const worktreeRoot = path.join(base, ".worktrees");
    const stateRoot = path.join(base, "state");
    const runId = "2026-07-30T07-08-38-116Z-27534-2a69b3cc";
    await addWorktree(repo, path.join(worktreeRoot, "kyamada1928--idea-foundry", "write", "issue-4", runId));
    const claimDir = writeClaimPath(stateRoot, "kyamada1928", "idea-foundry", 4);
    await fs.mkdir(claimDir, { recursive: true });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          pid: 1234,
          createdAt: "2026-07-30T07:08:38.116Z",
          repositoryOwner: "kyamada1928",
          repositoryName: "idea-foundry",
          issueNumber: 4,
          state: "blocked",
          reasonCode: "verification-environment-missing",
          supersededAt: "2026-07-30T07:30:00.000Z",
          oldWorktreePreservation: "PRESERVE_UNSAFE_REPAIR",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const taskStates = buildTerminalTaskStatesFromClaims({
      stateRoot,
      worktreeRoot,
      repositories: [{ repoKey: "idea-foundry", path: repo, githubRepo: "kyamada1928/idea-foundry" }],
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:done" }] }),
      getPullRequest: () => ({ state: "MERGED", headRefOid: "a".repeat(40) }),
      activeProcesses: () => false,
    });
    expect([...taskStates.values()]).toEqual([]);
  });
});
