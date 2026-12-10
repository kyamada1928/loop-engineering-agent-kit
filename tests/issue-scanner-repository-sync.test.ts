import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const isolatedGitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-repo-sync-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: isolatedGitEnv, stdio: ["pipe", "pipe", "pipe"] }).trim();
}

const calls: string[][] = [];
function execText(command: string, args: string[], options: { cwd?: string } = {}): string {
  calls.push(args);
  return execFileSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: isolatedGitEnv,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

async function commitFile(repo: string, name: string, content: string): Promise<void> {
  await fs.writeFile(path.join(repo, name), content);
  git(repo, "add", name);
  git(repo, "commit", "--quiet", "-m", name);
}

/** origin (bare) + local checkout + an upstream clone that can push new commits to origin. */
async function makeFixture(): Promise<{ local: string; upstream: string }> {
  const base = await makeTempDir("fixture");
  const origin = path.join(base, "origin.git");
  const local = path.join(base, "local");
  const upstream = path.join(base, "upstream");
  git(base, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(base, "clone", "--quiet", origin, local);
  await commitFile(local, "README.md", "one\n");
  git(local, "push", "--quiet", "origin", "main");
  git(base, "clone", "--quiet", origin, upstream);
  return { local, upstream };
}

async function advanceOrigin(upstream: string, name: string): Promise<void> {
  await commitFile(upstream, name, `${name}\n`);
  git(upstream, "push", "--quiet", "origin", "main");
}

afterEach(async () => {
  calls.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("pre-claim repository sync", () => {
  it("fetches and fast-forwards a clean default branch that is only behind origin", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { syncRepositoryBeforeClaim } = await import("../scripts/issue-scanner/repository-sync.mjs");
    const { local, upstream } = await makeFixture();
    const before = git(local, "rev-parse", "HEAD");
    await advanceOrigin(upstream, "a.txt");
    await advanceOrigin(upstream, "b.txt");
    const remoteHead = git(upstream, "rev-parse", "HEAD");

    const result = syncRepositoryBeforeClaim({ repoPath: local, execText, env: { NODE_ENV: "test" } });

    expect(result).toEqual({ action: "fast-forwarded", reasonCode: null, ahead: 0, behind: 2, before, after: remoteHead });
    expect(git(local, "rev-parse", "HEAD")).toBe(remoteHead);
    expect(git(local, "status", "--porcelain")).toBe("");
    expect(calls.some((args) => args.includes("--ff-only"))).toBe(true);
    expect(calls.flat()).not.toContain("--hard");
    expect(calls.flat()).not.toContain("rebase");
  });

  it("reports up-to-date without merging when nothing changed upstream", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { syncRepositoryBeforeClaim } = await import("../scripts/issue-scanner/repository-sync.mjs");
    const { local } = await makeFixture();

    const result = syncRepositoryBeforeClaim({ repoPath: local, execText, env: { NODE_ENV: "test" } });

    expect(result).toEqual({ action: "up-to-date", reasonCode: null, ahead: 0, behind: 0 });
    expect(calls.some((args) => args[0] === "merge")).toBe(false);
  });

  it("leaves a dirty checkout untouched without fetching", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { syncRepositoryBeforeClaim } = await import("../scripts/issue-scanner/repository-sync.mjs");
    const { local, upstream } = await makeFixture();
    const before = git(local, "rev-parse", "HEAD");
    await advanceOrigin(upstream, "a.txt");
    await fs.writeFile(path.join(local, "README.md"), "local edit\n");

    const result = syncRepositoryBeforeClaim({ repoPath: local, execText, env: { NODE_ENV: "test" } });

    expect(result).toEqual({ action: "skipped", reasonCode: "repository-dirty" });
    expect(git(local, "rev-parse", "HEAD")).toBe(before);
    expect(await fs.readFile(path.join(local, "README.md"), "utf8")).toBe("local edit\n");
    expect(calls.some((args) => args.includes("fetch"))).toBe(false);
  });

  it("fails closed for ahead and diverged default branches", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { syncRepositoryBeforeClaim } = await import("../scripts/issue-scanner/repository-sync.mjs");
    const { local, upstream } = await makeFixture();
    await commitFile(local, "local.txt", "local\n");
    const localHead = git(local, "rev-parse", "HEAD");

    expect(syncRepositoryBeforeClaim({ repoPath: local, execText, env: { NODE_ENV: "test" } })).toEqual({
      action: "skipped",
      reasonCode: "repository-ahead",
      ahead: 1,
      behind: 0,
    });

    await advanceOrigin(upstream, "remote.txt");
    expect(syncRepositoryBeforeClaim({ repoPath: local, execText, env: { NODE_ENV: "test" } })).toEqual({
      action: "skipped",
      reasonCode: "repository-diverged",
      ahead: 1,
      behind: 1,
    });
    expect(git(local, "rev-parse", "HEAD")).toBe(localHead);
    expect(calls.some((args) => args[0] === "merge")).toBe(false);
  });

  it("does not touch a checkout that is on a non-default branch", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { syncRepositoryBeforeClaim } = await import("../scripts/issue-scanner/repository-sync.mjs");
    const { local, upstream } = await makeFixture();
    git(local, "switch", "--quiet", "-c", "feature");
    await advanceOrigin(upstream, "a.txt");

    const result = syncRepositoryBeforeClaim({ repoPath: local, execText, env: { NODE_ENV: "test" } });

    expect(result).toEqual({ action: "skipped", reasonCode: "default-branch-mismatch" });
    expect(git(local, "branch", "--show-current")).toBe("feature");
    expect(calls.some((args) => args.includes("fetch"))).toBe(false);
  });

  it("skips without changes when origin cannot be fetched", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { syncRepositoryBeforeClaim } = await import("../scripts/issue-scanner/repository-sync.mjs");
    const { local } = await makeFixture();
    const before = git(local, "rev-parse", "HEAD");
    const failingFetch = (command: string, args: string[], options: { cwd?: string } = {}) => {
      if (args.includes("fetch")) throw new Error("network unavailable");
      return execText(command, args, options);
    };

    const result = syncRepositoryBeforeClaim({ repoPath: local, execText: failingFetch, env: { NODE_ENV: "test" } });

    expect(result).toEqual({ action: "skipped", reasonCode: "origin-fetch-failed" });
    expect(git(local, "rev-parse", "HEAD")).toBe(before);
  });

  it("skips when git inspection itself fails", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { syncRepositoryBeforeClaim } = await import("../scripts/issue-scanner/repository-sync.mjs");
    const result = syncRepositoryBeforeClaim({
      repoPath: "/nonexistent",
      execText: () => {
        throw new Error("not a git repository");
      },
      env: { NODE_ENV: "test" },
    });
    expect(result).toEqual({ action: "skipped", reasonCode: "repository-inspection-failed" });
  });
});

describe("issue scanner pre-claim sync wiring", () => {
  async function makeScannerFixture() {
    const base = await makeTempDir("scanner");
    const repo = path.join(base, "repo");
    await fs.mkdir(path.join(repo, ".git"), { recursive: true });
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    const stateRoot = path.join(base, "state");
    const env = {
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
      AGENT_KIT_ALLOWED_REPOS: repo,
      AGENT_KIT_STATE_ROOT: stateRoot,
      NODE_ENV: "test",
    };
    let issueLabels = ["agent:ready"];
    const scannerExecText = (command: string, args: string[], options: { input?: string } = {}) => {
      if (command === "git" && args[0] === "remote") return "https://github.com/kyamada1928/BookShelf.git";
      if (command === "gh" && args[0] === "api" && args[1] === "user") return "user";
      if (command === "gh" && args[0] === "repo") {
        return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "WRITE" });
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("/labels")) {
        return JSON.stringify(
          ["agent:ready", "agent:running", "agent:analyzed", "agent:blocked", "agent:failed"].map((name) => ({ name })),
        );
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("issues?state=open")) {
        return JSON.stringify([{ number: 8, state: "open", labels: [{ name: "agent:ready" }], title: "t", body: "b" }]);
      }
      if (command === "gh" && args[0] === "api" && args[1] === "--method" && args[2] === "PATCH") {
        issueLabels = (JSON.parse(options.input ?? "{}") as { labels: string[] }).labels;
        return "{}";
      }
      if (command === "gh" && args[0] === "api" && /issues\/8$/.test(String(args[1]))) {
        return JSON.stringify({ number: 8, state: "open", labels: issueLabels.map((name) => ({ name })), title: "t", body: "b" });
      }
      throw new Error(`unexpected ${command}`);
    };
    const invokeBridge = () => ({
      exitCode: 0,
      args: [],
      bridgePath: "bridge",
      result: {
        schemaVersion: 1,
        timestamp: "2026-07-27T00:00:00.000Z",
        repoKey: "bookshelf",
        issueNumber: 8,
        dryRun: false,
        runnerExitCode: 0,
        result: "runner-exited-zero",
        cleanupResult: "removed",
        worktreePreserved: false,
        reasonCode: null,
      },
    });
    return { repo, stateRoot, env, scannerExecText, invokeBridge };
  }

  it("syncs the source checkout before creating a fresh claim and reports the outcome", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runIssueScan } = await import("../scripts/issue-scanner/run.mjs");
    const { repo, stateRoot, env, scannerExecText, invokeBridge } = await makeScannerFixture();
    const order: string[] = [];
    const events: unknown[] = [];

    const result = runIssueScan({
      repoKey: "bookshelf",
      env,
      execText: scannerExecText,
      invokeBridge: (...args: unknown[]) => {
        order.push("bridge");
        return invokeBridge(...(args as []));
      },
      syncRepository: (syncOptions: { repoPath: string }) => {
        order.push("sync");
        expect(syncOptions.repoPath).toBe(fsSync.realpathSync(repo));
        expect(fsSync.existsSync(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-8"))).toBe(false);
        return { action: "fast-forwarded", reasonCode: null, ahead: 0, behind: 2 };
      },
      onRepositorySync: (event: unknown) => events.push(event),
      now: () => new Date("2026-07-27T03:00:00.000Z"),
      runId: "run-sync",
    });

    expect(result).toMatchObject({ claimCreated: true, candidateIssueNumber: 8, reasonCode: "issue-analyzed" });
    expect(order.slice(0, 2)).toEqual(["sync", "bridge"]);
    expect(events).toEqual([
      {
        event: "repository-fast-forwarded",
        repository: "kyamada1928/BookShelf",
        issueNumber: 8,
        runId: "run-sync",
        reason: null,
      },
    ]);
  });

  it("still claims when sync is skipped so the runner preflight decides fail-closed", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runIssueScan } = await import("../scripts/issue-scanner/run.mjs");
    const { env, scannerExecText, invokeBridge } = await makeScannerFixture();
    const events: Array<{ event: string; reason: string | null }> = [];

    const result = runIssueScan({
      repoKey: "bookshelf",
      env,
      execText: scannerExecText,
      invokeBridge,
      syncRepository: () => ({ action: "skipped", reasonCode: "repository-diverged", ahead: 1, behind: 1 }),
      onRepositorySync: (event: { event: string; reason: string | null }) => events.push(event),
      now: () => new Date("2026-07-27T03:00:00.000Z"),
      runId: "run-skip",
    });

    expect(result).toMatchObject({ claimCreated: true, candidateIssueNumber: 8 });
    expect(events).toMatchObject([{ event: "repository-sync-skipped", reason: "repository-diverged" }]);
  });

  it("does not sync during dry-run scans", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runIssueScan } = await import("../scripts/issue-scanner/run.mjs");
    const { env, scannerExecText } = await makeScannerFixture();
    let synced = false;

    const result = runIssueScan({
      repoKey: "bookshelf",
      dryRun: true,
      env,
      execText: scannerExecText,
      syncRepository: () => {
        synced = true;
        return { action: "up-to-date", reasonCode: null };
      },
      now: () => new Date("2026-07-27T03:00:00.000Z"),
    });

    expect(result).toMatchObject({ claimCreated: false });
    expect(synced).toBe(false);
  });
});
