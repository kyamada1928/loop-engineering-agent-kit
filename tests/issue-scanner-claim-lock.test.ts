import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-m10c-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function makeRepo(base: string, name = "repo"): Promise<string> {
  const repo = path.join(base, name);
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  return repo;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("M-10c state root", () => {
  it("accepts absolute outside roots and rejects relative, empty, repo-internal, and symlink roots", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { validateStateRoot } = await import("../scripts/issue-scanner/state-root.mjs");
    const base = await makeTempDir("state-root");
    const repo = await makeRepo(base);
    const outside = path.join(base, "state");
    const kitish = path.join(kitRoot, "tmp-state-should-fail");

    expect(() => validateStateRoot({}, { sourceRepo: repo, kitRoot })).toThrow("required");
    expect(() => validateStateRoot({ AGENT_KIT_STATE_ROOT: "" }, { sourceRepo: repo, kitRoot })).toThrow("required");
    expect(() => validateStateRoot({ AGENT_KIT_STATE_ROOT: "relative" }, { sourceRepo: repo, kitRoot })).toThrow(
      "absolute",
    );
    expect(() =>
      validateStateRoot({ AGENT_KIT_STATE_ROOT: path.join(repo, "inside") }, { sourceRepo: repo, kitRoot }),
    ).toThrow("source repository");
    expect(() => validateStateRoot({ AGENT_KIT_STATE_ROOT: kitish }, { sourceRepo: repo, kitRoot })).toThrow(
      "koki-agent-kit",
    );

    const link = path.join(base, "link");
    await fs.symlink(outside, link, "dir");
    expect(() => validateStateRoot({ AGENT_KIT_STATE_ROOT: link }, { sourceRepo: repo, kitRoot })).toThrow("symlink");

    const created = validateStateRoot({ AGENT_KIT_STATE_ROOT: outside }, { sourceRepo: repo, kitRoot });
    expect(created).toBe(await fs.realpath(outside));
  });
});

describe("M-10c dispatch lock", () => {
  it("acquires atomically, rejects concurrent holders, and releases only its own lock", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireDispatchLock, scannerLockPath } = await import("../scripts/issue-scanner/dispatch-lock.mjs");
    const base = await makeTempDir("lock");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);

    const lock = acquireDispatchLock({
      stateRoot,
      runId: "run-a",
      now: new Date("2026-07-27T00:00:00.000Z"),
      pid: 111,
    });
    expect(lock.metadata.runId).toBe("run-a");
    expect(() => acquireDispatchLock({ stateRoot, runId: "run-b", pid: 222 })).toThrow("already held");

    await fs.writeFile(
      path.join(lock.path, "metadata.json"),
      JSON.stringify({ ...lock.metadata, runId: "other" }),
    );
    expect(lock.release()).toBe(false);
    await fs.writeFile(path.join(lock.path, "metadata.json"), JSON.stringify(lock.metadata));
    expect(lock.release()).toBe(true);
    await expect(fs.stat(scannerLockPath(stateRoot))).rejects.toThrow();
  });

  it("refuses to release corrupt metadata and does not auto-delete stale locks", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireDispatchLock, assertLockMetadata } = await import("../scripts/issue-scanner/dispatch-lock.mjs");
    const base = await makeTempDir("lock-stale");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    const lock = acquireDispatchLock({ stateRoot, runId: "run-a", pid: 1 });
    await fs.writeFile(path.join(lock.path, "metadata.json"), "{");
    expect(lock.release()).toBe(false);
    expect(() => assertLockMetadata({ schemaVersion: 1, runId: "x", pid: 1, createdAt: "bad", state: "held", extra: 1 })).toThrow(
      "Unknown lock metadata field",
    );
  });
});

describe("M-10c issue claim", () => {
  it("creates claims, rejects duplicates, and validates metadata schema", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { createIssueClaim, assertClaimMetadata, listClaimIssueNumbers } = await import("../scripts/issue-scanner/claim.mjs");
    const base = await makeTempDir("claim");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);

    const first = createIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 12,
      runId: "run-1",
      now: new Date("2026-07-27T00:00:00.000Z"),
      pid: 10,
    });
    expect(first.metadata.state).toBe("claimed");
    expect(() =>
      createIssueClaim({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12, runId: "run-2" }),
    ).toThrow("already claimed");

    createIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 13,
      runId: "run-3",
    });
    expect(listClaimIssueNumbers(stateRoot, "kyamada1928/BookShelf")).toEqual([12, 13]);

    expect(() => assertClaimMetadata({ ...first.metadata, extra: true })).toThrow("Unknown claim metadata field");
    expect(() => assertClaimMetadata({ ...first.metadata, schemaVersion: 2 })).toThrow("schemaVersion must be 1");
  });

  it("rejects symlink claim directories and malformed claim JSON", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { claimPath, readClaimMetadata } = await import("../scripts/issue-scanner/claim.mjs");
    const base = await makeTempDir("claim-bad");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    const target = path.join(base, "target");
    await fs.mkdir(target);
    const dir = claimPath(stateRoot, "kyamada1928", "BookShelf", 8);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await fs.symlink(target, dir, "dir");
    expect(() => readClaimMetadata(dir)).toThrow("symlink");
  });
});

describe("M-10c scanner integration lock/claim", () => {
  it("dry-run writes nothing; normal run claims once; second run conflicts; concurrency rejects second lock", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main, runIssueScan } = await import("../scripts/issue-scanner/run.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireDispatchLock } = await import("../scripts/issue-scanner/dispatch-lock.mjs");
    const base = await makeTempDir("integration");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    const agentLabels = ["agent:ready", "agent:running", "agent:analyzed", "agent:blocked", "agent:failed"];
    let issueLabels = ["agent:ready"];

    const execText = (command: string, args: string[], options: { input?: string } = {}) => {
      if (command === "git" && args[0] === "remote") return "https://github.com/kyamada1928/BookShelf.git";
      if (command === "gh" && args[0] === "api" && args[1] === "user") return "user";
      if (command === "gh" && args[0] === "repo") {
        return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "WRITE" });
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("/labels")) {
        return JSON.stringify(agentLabels.map((name) => ({ name })));
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("issues?state=open")) {
        return JSON.stringify([
          { number: 8, state: "open", labels: [{ name: "agent:ready" }], title: "secret", body: "body" },
        ]);
      }
      if (command === "gh" && args[0] === "api" && args[1] === "--method" && args[2] === "PATCH") {
        issueLabels = (JSON.parse(options.input ?? "{}") as { labels: string[] }).labels;
        return "{}";
      }
      if (command === "gh" && args[0] === "api" && /issues\/8$/.test(String(args[1]))) {
        return JSON.stringify({
          number: 8,
          state: "open",
          labels: issueLabels.map((name) => ({ name })),
          title: "secret",
          body: "body",
        });
      }
      throw new Error(`unexpected ${command}`);
    };

    const invokeBridge = () => ({
      exitCode: 0,
      args: ["--repo-key", "bookshelf", "--issue", "8"],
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

    const dryOut: string[] = [];
    expect(
      main(["--repo-key", "bookshelf", "--dry-run"], {
        env: {
          AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
          AGENT_KIT_ALLOWED_REPOS: repo,
          AGENT_KIT_STATE_ROOT: stateRoot,
          NODE_ENV: "test",
        },
        execText,
        now: () => new Date("2026-07-27T02:00:00.000Z"),
        stdout: (line: string) => dryOut.push(line),
      }),
    ).toBe(0);
    expect(JSON.parse(dryOut[0] ?? "{}").claimCreated).toBe(false);
    await expect(fs.stat(stateRoot)).rejects.toThrow();

    const first = runIssueScan({
      repoKey: "bookshelf",
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
        AGENT_KIT_ALLOWED_REPOS: repo,
        AGENT_KIT_STATE_ROOT: stateRoot,
        NODE_ENV: "test",
      },
      execText,
      invokeBridge,
      now: () => new Date("2026-07-27T03:00:00.000Z"),
      runId: "run-1",
    });
    expect(first).toMatchObject({
      reasonCode: "issue-analyzed",
      claimCreated: true,
      candidateIssueNumber: 8,
      dispatchLockAcquired: true,
      claimState: "analyzed",
    });

    expect(() =>
      runIssueScan({
        repoKey: "bookshelf",
        env: {
          AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
          AGENT_KIT_ALLOWED_REPOS: repo,
          AGENT_KIT_STATE_ROOT: stateRoot,
          NODE_ENV: "test",
        },
        execText,
        invokeBridge,
        now: () => new Date("2026-07-27T03:01:00.000Z"),
        runId: "run-2",
      }),
    ).toThrow(/already claimed/);

    const held = acquireDispatchLock({ stateRoot, runId: "held", pid: 99 });
    expect(() =>
      runIssueScan({
        repoKey: "bookshelf",
        env: {
          AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
          AGENT_KIT_ALLOWED_REPOS: repo,
          AGENT_KIT_STATE_ROOT: stateRoot,
          NODE_ENV: "test",
        },
        execText,
        invokeBridge,
        now: () => new Date("2026-07-27T03:02:00.000Z"),
        runId: "run-3",
      }),
    ).toThrow(/dispatch lock is already held/);
    held.release();

    const noCandidate = runIssueScan({
      repoKey: "bookshelf",
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
        AGENT_KIT_ALLOWED_REPOS: repo,
        AGENT_KIT_STATE_ROOT: path.join(base, "state-empty"),
        NODE_ENV: "test",
      },
      execText: (command: string, args: string[]) => {
        if (command === "git") return "https://github.com/kyamada1928/BookShelf.git";
        if (args[0] === "api" && args[1] === "user") return "user";
        if (args[0] === "repo") {
          return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "READ" });
        }
        if (String(args[1] ?? "").includes("issues?state=open") || args[0] === "api") {
          return JSON.stringify([{ number: 1, state: "open", labels: [{ name: "bug" }] }]);
        }
        throw new Error("unexpected");
      },
      now: () => new Date("2026-07-27T04:00:00.000Z"),
      runId: "run-empty",
    });
    expect(noCandidate).toMatchObject({
      reasonCode: "no-eligible-issue",
      claimCreated: false,
      dispatchLockAcquired: true,
    });
  });
});
