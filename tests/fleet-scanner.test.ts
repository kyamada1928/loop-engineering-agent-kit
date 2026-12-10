import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function importFleetScanner() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-scanner/scanner.mjs");
}

async function importFleetAuto() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-auto-onboarding/auto.mjs");
}

async function importFleetPlist() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-scanner/plist.mjs");
}

async function importFleetCutover() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-scanner/cutover.mjs");
}

async function importFleetInstaller() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/install-fleet-scanner.mjs");
}

async function importFleetConfig() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-scanner/config.mjs");
}

async function importClaim() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/issue-scanner/claim.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-scanner-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function repo(repoKey: string, identity: string, localPath: string, state = "ACTIVE") {
  const [owner, name] = identity.split("/");
  const realPath = fsSync.existsSync(localPath) ? fsSync.realpathSync(localPath) : path.resolve(localPath);
  return {
    repoKey,
    owner,
    repo: name,
    identity,
    local: { path: localPath, realPath },
    defaultBranch: "main",
    state,
    discoveredAt: "2026-07-29T00:00:00.000Z",
    activatedAt: state === "ACTIVE" ? "2026-07-29T00:00:00.000Z" : null,
    lastHealthCheckAt: null,
    reasonCode: state === "BLOCKED" ? "DIRTY_CANONICAL_CHECKOUT" : null,
  };
}

function registry(repositories: ReturnType<typeof repo>[]) {
  return { schemaVersion: 1, repositories };
}

function issue(number: number, created_at: string, labels = ["agent:ready"]) {
  return { number, state: "open", labels: labels.map((name) => ({ name })), created_at };
}

async function fixtureRegistry() {
  const base = await makeTempDir("repos");
  const bookshelf = path.join(base, "BookShelf");
  const mapalbum = path.join(base, "MapAlbum");
  const other = path.join(base, "Other");
  await fs.mkdir(bookshelf, { recursive: true });
  await fs.mkdir(mapalbum, { recursive: true });
  await fs.mkdir(other, { recursive: true });
  return {
    bookshelf,
    mapalbum,
    other,
    registry: registry([
      repo("bookshelf", "kyamada1928/BookShelf", bookshelf, "ACTIVE"),
      repo("mapalbum", "kyamada1928/MapAlbum", mapalbum, "BLOCKED"),
      repo("other", "kyamada1928/Other", other, "DISABLED"),
    ]),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("fleet scanner", () => {
  it("persists trusted workspace-write enablement from Fleet config only when explicitly set to true", async () => {
    const { applyFleetScannerConfigEnv } = await importFleetConfig();
    const config = {
      schemaVersion: 1,
      repoMapFile: "/tmp/repo-map.json",
      allowedRepos: ["/tmp/BookShelf"],
      worktreeRoot: "/tmp/worktrees",
      stateRoot: "/tmp/state",
      workspaceWriteEnabled: true,
    };
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_WORKSPACE_WRITE: "0" }, config).AGENT_KIT_ENABLE_WORKSPACE_WRITE).toBe("1");
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" }, { ...config, workspaceWriteEnabled: false }).AGENT_KIT_ENABLE_WORKSPACE_WRITE).toBeUndefined();
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" }, { ...config, workspaceWriteEnabled: undefined }).AGENT_KIT_ENABLE_WORKSPACE_WRITE).toBeUndefined();
  });

  it("persists trusted local commit enablement from Fleet config only when explicitly set to true", async () => {
    const { applyFleetScannerConfigEnv } = await importFleetConfig();
    const config = {
      schemaVersion: 1,
      repoMapFile: "/tmp/repo-map.json",
      allowedRepos: ["/tmp/BookShelf"],
      worktreeRoot: "/tmp/worktrees",
      stateRoot: "/tmp/state",
      workspaceWriteEnabled: true,
      localCommitEnabled: true,
    };
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_LOCAL_COMMIT: "0" }, config).AGENT_KIT_ENABLE_LOCAL_COMMIT).toBe("1");
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_LOCAL_COMMIT: "1" }, { ...config, localCommitEnabled: false }).AGENT_KIT_ENABLE_LOCAL_COMMIT).toBeUndefined();
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_LOCAL_COMMIT: "1" }, { ...config, localCommitEnabled: undefined }).AGENT_KIT_ENABLE_LOCAL_COMMIT).toBeUndefined();
  });

  it("persists trusted remote publish enablement from Fleet config only when explicitly set to true", async () => {
    const { applyFleetScannerConfigEnv } = await importFleetConfig();
    const config = {
      schemaVersion: 1,
      repoMapFile: "/tmp/repo-map.json",
      allowedRepos: ["/tmp/BookShelf"],
      worktreeRoot: "/tmp/worktrees",
      stateRoot: "/tmp/state",
      workspaceWriteEnabled: true,
      localCommitEnabled: true,
      remotePublishEnabled: true,
    };
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_REMOTE_PUBLISH: "0" }, config).AGENT_KIT_ENABLE_REMOTE_PUBLISH).toBe("1");
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_REMOTE_PUBLISH: "1" }, { ...config, remotePublishEnabled: false }).AGENT_KIT_ENABLE_REMOTE_PUBLISH).toBeUndefined();
    expect(applyFleetScannerConfigEnv({ AGENT_KIT_ENABLE_REMOTE_PUBLISH: "1" }, { ...config, remotePublishEnabled: undefined }).AGENT_KIT_ENABLE_REMOTE_PUBLISH).toBeUndefined();
  });

  it("safe-stops with no ACTIVE repositories and ignores BLOCKED/DISABLED repos", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const result = await runFleetScan({
      registry: registry([repo("mapalbum", "kyamada1928/MapAlbum", fx.mapalbum, "BLOCKED"), repo("other", "kyamada1928/Other", fx.other, "DISABLED")]),
      dryRun: true,
      now: () => new Date("2026-07-29T01:00:00.000Z"),
    });
    expect(result).toMatchObject({
      activeRepositoryCount: 0,
      scannedRepositoryCount: 0,
      candidateFound: false,
      reasonCode: "no-active-repository",
    });
  });

  it("runs periodic workspace janitor at most when rate limit allows", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const calls: string[] = [];
    const first = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      dryRun: true,
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [],
      now: () => new Date("2026-07-30T00:00:00.000Z"),
      workspaceJanitor: () => {
        calls.push("janitor");
        return { summary: { safeRemovable: 0, removed: 0 } };
      },
      lastJanitorAt: null,
    });
    const second = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      dryRun: true,
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [],
      now: () => new Date("2026-07-30T12:00:00.000Z"),
      workspaceJanitor: () => {
        calls.push("janitor");
        return { summary: { safeRemovable: 0, removed: 0 } };
      },
      lastJanitorAt: "2026-07-30T00:00:00.000Z",
    });
    expect(calls).toEqual(["janitor"]);
    expect(first.workspaceJanitor).toMatchObject({ summary: { removed: 0 } });
    expect(second.workspaceJanitor).toBeNull();
  });

  it("dispatches a stale dead agent:running claim even when no agent:ready issue exists", async () => {
    const { runFleetScan } = await importFleetScanner();
    const { createIssueClaim, updateIssueClaim } = await importClaim();
    const fx = await fixtureRegistry();
    const stateRoot = path.join(fx.bookshelf, "state");
    await fs.mkdir(stateRoot, { recursive: true });
    const created = createIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 47,
      runId: "run-47",
      now: new Date("2026-09-06T15:48:00.897Z"),
      pid: 89895,
    });
    updateIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 47,
      expectedRunId: created.metadata.runId,
      toState: "running",
      now: new Date("2026-09-06T15:48:02.356Z"),
      patch: { startedAt: "2026-09-06T15:48:02.356Z" },
    });
    const dispatches: Array<{ repoKey: string }> = [];
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      env: { AGENT_KIT_STATE_ROOT: stateRoot },
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [issue(47, "2026-09-06T15:44:36.000Z", ["agent:running"])],
      isPidAlive: () => false,
      now: () => new Date("2026-09-06T16:04:02.356Z"),
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push({ repoKey: options.repoKey });
        return { reasonCode: "issue-analyzed", claimState: "analyzed" };
      },
    });
    expect(dispatches).toEqual([{ repoKey: "bookshelf" }]);
    expect(result).toMatchObject({
      candidateFound: true,
      selectedIssueNumber: 47,
      dispatchInvoked: true,
      reasonCode: "dispatched",
    });
  });

  it("discovers a pre-#89 dead agent:running claim even when dispatch consumption is blocked", async () => {
    const { runFleetScan } = await importFleetScanner();
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireDispatchLock } = await import("../scripts/issue-scanner/dispatch-lock.mjs");
    const fx = await fixtureRegistry();
    const stateRoot = path.join(fx.bookshelf, "state");
    await fs.mkdir(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-18"), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-18", "claim.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        runId: "m15-poc-readonly-4",
        state: "analyzed",
        issueNumber: 18,
        repositoryOwner: "kyamada1928",
        repositoryName: "BookShelf",
        approvalContextDigest: "m15-poc-digest-4",
        reasonCode: "m15-poc-analyzed",
      }, null, 2)}\n`,
    );
    await fs.mkdir(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47"), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47", "claim.json"),
      `${JSON.stringify({
        state: "running",
        pid: 89895,
        createdAt: "2026-09-06T15:48:00.897Z",
        startedAt: "2026-09-06T15:48:02.356Z",
        updatedAt: "2026-09-06T15:48:02.356Z",
        runId: "696e327f-0d6e-442d-b8af-963d712191bd",
      }, null, 2)}\n`,
    );
    acquireDispatchLock({
      stateRoot,
      runId: "696e327f-0d6e-442d-b8af-963d712191bd",
      now: new Date("2026-09-06T15:47:59.614Z"),
      pid: 89895,
    });
    const dispatches: Array<{ repoKey: string }> = [];
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      env: { AGENT_KIT_STATE_ROOT: stateRoot },
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [issue(47, "2026-09-06T15:44:36.000Z", ["agent:running"])],
      isPidAlive: () => false,
      now: () => new Date("2026-09-06T16:04:02.356Z"),
      consumeDispatchRequests: true,
      dispatchConsumer: async () => ({ result: "blocked", reasonCode: "issue-fetch-failed" }),
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push({ repoKey: options.repoKey });
        return { reasonCode: "issue-analyzed", claimState: "analyzed" };
      },
    });
    expect(dispatches).toEqual([{ repoKey: "bookshelf" }]);
    expect(result).toMatchObject({
      candidateFound: true,
      selectedIssueNumber: 47,
      dispatchInvoked: true,
      reasonCode: "dispatched",
    });
    expect(result.staleRunningEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "stale-running-candidate",
          repository: "kyamada1928/BookShelf",
          issueNumber: 47,
          runId: "696e327f-0d6e-442d-b8af-963d712191bd",
        }),
      ]),
    );
    const logText = await fs.readFile(path.join(stateRoot, "logs", "fleet-scanner.jsonl"), "utf8");
    expect(logText).toContain("stale-running-candidate");
    expect(logText).toContain("issueNumber\":47");
  });

  it("does not dispatch a stale claim from an unauthorized repository", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const stateRoot = path.join(fx.bookshelf, "state");
    await fs.mkdir(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47"), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47", "claim.json"),
      `${JSON.stringify({
        state: "running",
        pid: 89895,
        createdAt: "2026-09-06T15:48:00.897Z",
        startedAt: "2026-09-06T15:48:02.356Z",
        updatedAt: "2026-09-06T15:48:02.356Z",
        runId: "696e327f-0d6e-442d-b8af-963d712191bd",
      }, null, 2)}\n`,
    );
    const dispatches: string[] = [];
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      env: { AGENT_KIT_STATE_ROOT: stateRoot },
      resolveRepoFromMap: () => fx.other,
      listOpenIssues: () => [issue(47, "2026-09-06T15:44:36.000Z", ["agent:running"])],
      isPidAlive: () => false,
      now: () => new Date("2026-09-06T16:04:02.356Z"),
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push(options.repoKey);
        return { reasonCode: "issue-analyzed" };
      },
    });
    expect(dispatches).toEqual([]);
    expect(result).toMatchObject({ candidateFound: false, reasonCode: "no-eligible-issue" });
  });

  it("still discovers a stale running claim when the GitHub issue list contains a malformed sibling", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const stateRoot = path.join(fx.bookshelf, "state");
    await fs.mkdir(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47"), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47", "claim.json"),
      `${JSON.stringify({
        state: "running",
        pid: 89895,
        createdAt: "2026-09-06T15:48:00.897Z",
        startedAt: "2026-09-06T15:48:02.356Z",
        updatedAt: "2026-09-06T15:48:02.356Z",
        runId: "696e327f-0d6e-442d-b8af-963d712191bd",
      }, null, 2)}\n`,
    );
    const dispatches: string[] = [];
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      env: { AGENT_KIT_STATE_ROOT: stateRoot },
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [{ number: "bad" }, issue(47, "2026-09-06T15:44:36.000Z", ["agent:running"])],
      isPidAlive: () => false,
      now: () => new Date("2026-09-06T16:04:02.356Z"),
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push(options.repoKey);
        return { reasonCode: "issue-analyzed" };
      },
    });
    expect(dispatches).toEqual(["bookshelf"]);
    expect(result).toMatchObject({ selectedIssueNumber: 47, reasonCode: "dispatched" });
  });

  it("records pre-claim repository sync outcomes in the fleet scanner log", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const stateRoot = path.join(fx.bookshelf, "state");
    await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      env: { AGENT_KIT_STATE_ROOT: stateRoot },
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [issue(7, "2026-10-02T03:00:00.000Z", ["agent:ready"])],
      now: () => new Date("2026-10-02T04:06:00.000Z"),
      runIssueScan: (options: { onRepositorySync: (event: Record<string, unknown>) => void }) => {
        options.onRepositorySync({
          event: "repository-fast-forwarded",
          repository: "kyamada1928/BookShelf",
          issueNumber: 7,
          runId: "run-sync",
          reason: null,
        });
        return { reasonCode: "issue-analyzed" };
      },
    });
    const logText = await fs.readFile(path.join(stateRoot, "logs", "fleet-scanner.jsonl"), "utf8");
    expect(JSON.parse(logText.trim().split("\n").at(-1) ?? "{}")).toEqual({
      event: "repository-fast-forwarded",
      repository: "kyamada1928/BookShelf",
      issueNumber: 7,
      runId: "run-sync",
      reason: null,
    });
  });

  it("fetches the GitHub Issue by number when the open-issue list fails", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const stateRoot = path.join(fx.bookshelf, "state");
    await fs.mkdir(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47"), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-47", "claim.json"),
      `${JSON.stringify({
        state: "running",
        pid: 89895,
        createdAt: "2026-09-06T15:48:00.897Z",
        startedAt: "2026-09-06T15:48:02.356Z",
        updatedAt: "2026-09-06T15:48:02.356Z",
        runId: "696e327f-0d6e-442d-b8af-963d712191bd",
      }, null, 2)}\n`,
    );
    const dispatches: string[] = [];
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      env: { AGENT_KIT_STATE_ROOT: stateRoot, NODE_ENV: "test" },
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => {
        throw new Error("github list unavailable");
      },
      execText: (command: string, args: string[]) => {
        if (command === "gh" && String(args[1] ?? "").includes("issues/47")) {
          return JSON.stringify({ number: 47, state: "open", labels: [{ name: "agent:running" }] });
        }
        throw new Error(`unexpected ${command} ${args.join(" ")}`);
      },
      isPidAlive: () => false,
      now: () => new Date("2026-09-06T16:04:02.356Z"),
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push(options.repoKey);
        return { reasonCode: "issue-analyzed" };
      },
    });
    expect(dispatches).toEqual(["bookshelf"]);
    expect(result).toMatchObject({ selectedIssueNumber: 47, reasonCode: "dispatched" });
  });

  it("reconciles Discord decision deliveries each tick only while the shared authority file names Discord", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const stateRoot = path.join(fx.bookshelf, "state");
    await fs.mkdir(stateRoot, { recursive: true });
    const reconciled: Array<Record<string, unknown>> = [];
    const scan = () =>
      runFleetScan({
        registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
        env: { AGENT_KIT_STATE_ROOT: stateRoot },
        resolveRepoFromMap: () => fx.bookshelf,
        listOpenIssues: () => [],
        recoverIncompleteMergeApprovals: async () => {},
        reconcileDiscordDeliveries: async (input: Record<string, unknown>) => {
          reconciled.push(input);
          return { deliveries: [] };
        },
      });
    await scan();
    expect(reconciled).toEqual([]);
    const authorityFile = path.join(stateRoot, "human-decision", "authority.json");
    await fs.mkdir(path.dirname(authorityFile), { recursive: true });
    await fs.writeFile(
      authorityFile,
      `${JSON.stringify({ schemaVersion: 1, authorityTransport: "discord", discord: { guildId: "1000000000000000005", allowedUserIds: ["1000000000000000004"] } })}\n`,
      { mode: 0o600 },
    );
    await scan();
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({ stateRoot, authority: { ok: true, authorityTransport: "discord" } });
    await fs.chmod(authorityFile, 0o644);
    await scan();
    expect(reconciled).toHaveLength(1);
  });

  it("scans one ACTIVE repo, selects one candidate, and dispatches through the existing issue scanner", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const dispatches: Array<{ repoKey: string }> = [];
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [issue(9, "2026-07-29T01:00:00.000Z")],
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push({ repoKey: options.repoKey });
        return { reasonCode: "issue-analyzed", claimState: "analyzed" };
      },
      now: () => new Date("2026-07-29T02:00:00.000Z"),
    });
    expect(dispatches).toEqual([{ repoKey: "bookshelf" }]);
    expect(result).toMatchObject({
      candidateFound: true,
      selectedRepoKey: "bookshelf",
      selectedRepository: "kyamada1928/BookShelf",
      selectedIssueNumber: 9,
      dispatchInvoked: true,
      reasonCode: "dispatched",
    });
  });

  it("recovers incomplete merge approvals before consuming dispatch requests", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const calls: string[] = [];
    await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      dryRun: false,
      env: { AGENT_KIT_STATE_ROOT: path.join(fx.bookshelf, "state") },
      recoverIncompleteMergeApprovals: async () => {
        calls.push("recover");
        return { result: "replacement-requested", merged: 0, replaced: 1 };
      },
      consumeDispatchRequests: true,
      dispatchConsumer: async () => {
        calls.push("dispatch");
        return { result: "consumed", repoKey: "bookshelf", issueNumber: 21 };
      },
      listOpenIssues: () => {
        throw new Error("scan must not start before merge recovery");
      },
    });
    expect(calls).toEqual(["recover", "dispatch"]);
  });

  it("consumes approved durable dispatch requests before scanning new agent:ready issues", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const issueScans: string[] = [];
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      dryRun: false,
      resolveRepoFromMap: () => fx.bookshelf,
      consumeDispatchRequests: true,
      dispatchConsumer: async () => ({ result: "consumed", repoKey: "bookshelf", issueNumber: 21 }),
      listOpenIssues: ({ githubRepo }: { githubRepo: string }) => {
        issueScans.push(githubRepo);
        return [issue(22, "2026-07-30T01:00:00.000Z")];
      },
    });
    expect(issueScans).toEqual([]);
    expect(result).toMatchObject({
      candidateFound: false,
      dispatchInvoked: true,
      reasonCode: "dispatch-consumed",
      dispatchConsumer: { result: "consumed", repoKey: "bookshelf", issueNumber: 21 },
    });
  });

  it("handles multiple ACTIVE repos, picks the oldest eligible candidate, and dispatches at most one issue per cycle", async () => {
    const { runFleetScan } = await importFleetScanner();
    const base = await makeTempDir("multi");
    const alpha = path.join(base, "Alpha");
    const beta = path.join(base, "Beta");
    await fs.mkdir(alpha, { recursive: true });
    await fs.mkdir(beta, { recursive: true });
    const dispatches: string[] = [];
    const result = await runFleetScan({
      registry: registry([
        repo("alpha", "kyamada1928/Alpha", alpha, "ACTIVE"),
        repo("beta", "kyamada1928/Beta", beta, "ACTIVE"),
      ]),
      resolveRepoFromMap: (repoKey: string) => (repoKey === "alpha" ? alpha : beta),
      listOpenIssues: ({ githubRepo }: { githubRepo: string }) =>
        githubRepo.endsWith("/Alpha")
          ? [issue(1, "2026-07-29T03:00:00.000Z")]
          : [issue(1, "2026-07-29T02:00:00.000Z")],
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push(options.repoKey);
        return { reasonCode: "issue-analyzed" };
      },
    });
    expect(result).toMatchObject({ selectedRepoKey: "beta", selectedIssueNumber: 1 });
    expect(dispatches).toEqual(["beta"]);
  });

  it("uses stable repository identity and issue number tie-breaks for deterministic restart behavior", async () => {
    const { runFleetScan } = await importFleetScanner();
    const base = await makeTempDir("tie");
    const alpha = path.join(base, "Alpha");
    const beta = path.join(base, "Beta");
    await fs.mkdir(alpha, { recursive: true });
    await fs.mkdir(beta, { recursive: true });
    const options = {
      registry: registry([
        repo("beta", "kyamada1928/Beta", beta, "ACTIVE"),
        repo("alpha", "kyamada1928/Alpha", alpha, "ACTIVE"),
      ]),
      dryRun: true,
      resolveRepoFromMap: (repoKey: string) => (repoKey === "alpha" ? alpha : beta),
      listOpenIssues: () => [issue(2, "2026-07-29T02:00:00.000Z"), issue(1, "2026-07-29T02:00:00.000Z")],
    };
    const first = await runFleetScan(options);
    const second = await runFleetScan(options);
    expect(first).toMatchObject({ selectedRepoKey: "alpha", selectedIssueNumber: 1 });
    expect(second).toMatchObject({ selectedRepoKey: "alpha", selectedIssueNumber: 1 });
  });

  it("keeps MapAlbum BLOCKED out of scan and dispatch even when it has agent:ready issues", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const seen: string[] = [];
    const result = await runFleetScan({
      registry: fx.registry,
      dryRun: true,
      resolveRepoFromMap: (repoKey: string) => (repoKey === "bookshelf" ? fx.bookshelf : fx.mapalbum),
      listOpenIssues: ({ githubRepo }: { githubRepo: string }) => {
        seen.push(githubRepo);
        return githubRepo.endsWith("/BookShelf") ? [] : [issue(7, "2026-07-29T01:00:00.000Z")];
      },
    });
    expect(seen).toEqual(["kyamada1928/BookShelf"]);
    expect(result).toMatchObject({ candidateFound: false, reasonCode: "no-eligible-issue" });
  });

  it("requires Fleet ACTIVE plus existing repo map and allowlist authorization", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      dryRun: true,
      resolveRepoFromMap: () => {
        throw new Error("not allowlisted");
      },
      listOpenIssues: () => [issue(3, "2026-07-29T01:00:00.000Z")],
    });
    expect(result.repositoryResults[0]).toMatchObject({
      scanned: false,
      candidateFound: false,
      reasonCode: "authorization-failed",
    });
    expect(result).toMatchObject({ candidateFound: false, dispatchInvoked: false });
  });

  it("derives scanner authorization from Fleet ACTIVE sync instead of stale legacy env allowlist", async () => {
    const { runFleetScan } = await importFleetScanner();
    const { syncActiveAuthorization } = await importFleetAuto();
    const base = await makeTempDir("fleet-auth");
    const bookshelf = path.join(base, "BookShelf");
    const idea = path.join(base, "idea-foundry");
    const mapalbum = path.join(base, "MapAlbum");
    await fs.mkdir(bookshelf, { recursive: true });
    await fs.mkdir(idea, { recursive: true });
    await fs.mkdir(mapalbum, { recursive: true });
    const activeRegistry = registry([
      repo("bookshelf", "kyamada1928/BookShelf", bookshelf, "ACTIVE"),
      repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE"),
      repo("mapalbum", "kyamada1928/MapAlbum", mapalbum, "BLOCKED"),
    ]);
    const baseConfig = {
      schemaVersion: 1,
      repoMapFile: path.join(base, "repo-map.json"),
      allowedRepos: [bookshelf],
      worktreeRoot: path.join(base, "worktrees"),
      stateRoot: path.join(base, "state"),
    };
    const authorizationSync = syncActiveAuthorization({ registry: activeRegistry, baseConfig });
    const seen: string[] = [];
    const result = await runFleetScan({
      registry: activeRegistry,
      dryRun: true,
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: baseConfig.repoMapFile,
        AGENT_KIT_ALLOWED_REPOS: bookshelf,
        AGENT_KIT_WORKTREE_ROOT: baseConfig.worktreeRoot,
        AGENT_KIT_STATE_ROOT: baseConfig.stateRoot,
      },
      enableAutoOnboarding: true,
      syncAuthorization: true,
      baseConfig,
      autoOnboard: async () => ({ registry: activeRegistry, authorizationSync, summary: { active: 2, blockedTotal: 1 } }),
      listOpenIssues: ({ githubRepo }: { githubRepo: string }) => {
        seen.push(githubRepo);
        return [];
      },
    });

    expect(seen.sort()).toEqual(["kyamada1928/BookShelf", "kyamada1928/idea-foundry"]);
    expect(result.repositoryResults).toEqual([
      expect.objectContaining({ repoKey: "bookshelf", scanned: true, reasonCode: "no-eligible-issue" }),
      expect.objectContaining({ repoKey: "idea-foundry", scanned: true, reasonCode: "no-eligible-issue" }),
    ]);
    expect(result.repositoryResults.some((entry: { repoKey: string }) => entry.repoKey === "mapalbum")).toBe(false);
  });

  it("rejects ACTIVE repo map path drift before GitHub scan", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const result = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      dryRun: true,
      resolveRepoFromMap: () => fx.mapalbum,
      listOpenIssues: () => {
        throw new Error("must not scan");
      },
    });
    expect(result.repositoryResults[0]).toMatchObject({ scanned: false, reasonCode: "authorization-drift" });
  });

  it("isolates repository-specific GitHub read failures and still dispatches another ACTIVE repo", async () => {
    const { runFleetScan } = await importFleetScanner();
    const base = await makeTempDir("failure");
    const fail = path.join(base, "Fail");
    const pass = path.join(base, "Pass");
    await fs.mkdir(fail, { recursive: true });
    await fs.mkdir(pass, { recursive: true });
    const result = await runFleetScan({
      registry: registry([repo("fail", "kyamada1928/Fail", fail, "ACTIVE"), repo("pass", "kyamada1928/Pass", pass, "ACTIVE")]),
      resolveRepoFromMap: (repoKey: string) => (repoKey === "fail" ? fail : pass),
      listOpenIssues: ({ githubRepo }: { githubRepo: string }) => {
        if (githubRepo.endsWith("/Fail")) throw new Error("transient");
        return [issue(5, "2026-07-29T01:00:00.000Z")];
      },
      runIssueScan: () => ({ reasonCode: "issue-analyzed" }),
    });
    expect(result.repositoryResults.find((entry: { repoKey: string }) => entry.repoKey === "fail")).toMatchObject({
      reasonCode: "github-read-failed",
    });
    expect(result).toMatchObject({ selectedRepoKey: "pass", dispatchInvoked: true });
  });

  it("safe-stops on corrupted registry and does not dispatch", async () => {
    const { runFleetScan, FleetScannerError } = await importFleetScanner();
    await expect(
      runFleetScan({
        loadRegistry: async () => {
          throw new Error("Fleet registry is corrupted JSON");
        },
        runIssueScan: () => {
          throw new Error("must not dispatch");
        },
      }),
    ).rejects.toMatchObject({ reasonCode: "registry-untrusted" });
    expect(FleetScannerError).toBeDefined();
  });

  it("preserves existing issue scanner claim identity by repository plus issue number", async () => {
    const { claimPath } = await importClaim();
    const stateRoot = await makeTempDir("claims");
    const bookshelfClaim = claimPath(stateRoot, "kyamada1928", "BookShelf", 19);
    const mapAlbumClaim = claimPath(stateRoot, "kyamada1928", "MapAlbum", 19);
    expect(bookshelfClaim).not.toBe(mapAlbumClaim);
    expect(bookshelfClaim).toContain("kyamada1928--BookShelf");
    expect(mapAlbumClaim).toContain("kyamada1928--MapAlbum");
  });

  it("keeps duplicate dispatch prevention, running claims, terminal issues, global lock, and restart reconcile in existing dispatch path", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const results = [
      { reasonCode: "claim-already-running", claimState: "running", dispatchLockAcquired: false },
      { reasonCode: "issue-terminal", claimState: "analyzed" },
    ];
    const first = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [issue(4, "2026-07-29T01:00:00.000Z")],
      runIssueScan: () => results.shift(),
    });
    const second = await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [issue(4, "2026-07-29T01:00:00.000Z")],
      runIssueScan: () => results.shift(),
    });
    expect(first.dispatchResult).toMatchObject({ reasonCode: "claim-already-running" });
    expect(second.dispatchResult).toMatchObject({ reasonCode: "issue-terminal" });
  });

  it("validates LaunchAgent plist policy and cutover rollback planning", async () => {
    const { buildFleetScannerPlistXml } = await importFleetPlist();
    const { assertNoSimultaneousScanners, planScannerCutover, planRollback } = await importFleetCutover();
    const plist = buildFleetScannerPlistXml({
      nodePath: "/usr/local/bin/node",
      scannerPath: "/kit/scripts/fleet-scanner.mjs",
      configPath: "/Users/example/.config/koki-agent-kit/fleet-scanner.json",
      home: "/Users/example",
      pathEnv: "/usr/bin:/bin",
    });
    expect(plist).toContain("com.koki.agent-kit.fleet-scanner");
    expect(plist).toContain("<string>--config</string>");
    expect(plist).toContain("fleet-scanner.json");
    expect(plist).toContain("<integer>300</integer>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <false/>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <false/>");
    expect(() =>
      assertNoSimultaneousScanners({
        "com.koki.agent-kit.bookshelf-scanner": "running",
        "com.koki.agent-kit.fleet-scanner": "running",
      }),
    ).toThrow("must not run simultaneously");
    expect(planScannerCutover({ oldStatus: "running", newStatus: "missing", validationsPassed: true })).toMatchObject({
      proceed: true,
      actions: ["stop-old-scanner", "install-new-scanner", "load-new-scanner"],
    });
    expect(planRollback({ newScannerHealthy: false, oldScannerPreviouslyLoaded: true })).toMatchObject({
      rollbackRequired: true,
      actions: ["stop-new-scanner", "restore-old-scanner"],
    });
  });

  it("plans and applies Fleet scanner config/plist without invoking launchctl", async () => {
    const { applyFleetScannerInstall } = await importFleetInstaller();
    const base = await makeTempDir("install");
    const calls: Array<{ targetPath: string; finalMode: number; tempPrefix: string }> = [];
    const result = applyFleetScannerInstall(
      {
        configPath: path.join(base, "fleet-scanner.json"),
        plistPath: path.join(base, "com.koki.agent-kit.fleet-scanner.plist"),
        config: {
          schemaVersion: 1,
          repoMapFile: path.join(base, "repo-map.json"),
          allowedRepos: [path.join(base, "BookShelf")],
          worktreeRoot: path.join(base, "worktrees"),
          stateRoot: path.join(base, "state"),
        },
        plistContents: "<plist/>",
        dryRun: false,
      },
      {
        commitAtomicFileWrite: (targetPath: string, _contents: string, finalMode: number, tempPrefix: string) => {
          calls.push({ targetPath, finalMode, tempPrefix });
        },
      },
    );
    expect(result).toMatchObject({ dryRun: false, partialApply: false, configApplied: true, plistApplied: true });
    expect(calls).toEqual([
      { targetPath: path.join(base, "fleet-scanner.json"), finalMode: 0o600, tempPrefix: "fleet-scanner" },
      {
        targetPath: path.join(base, "com.koki.agent-kit.fleet-scanner.plist"),
        finalMode: 0o644,
        tempPrefix: "com.koki.agent-kit.fleet-scanner",
      },
    ]);
  });

  it("preserves an existing workspace write setting when installer updates unrelated Fleet config", async () => {
    const { applyFleetScannerInstall } = await importFleetInstaller();
    const base = await makeTempDir("install-preserve-write");
    const configPath = path.join(base, "fleet-scanner.json");
    const plistPath = path.join(base, "com.koki.agent-kit.fleet-scanner.plist");
    await fs.writeFile(path.join(base, "old-repo-map.json"), "{}\n", { mode: 0o600 });
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          repoMapFile: path.join(base, "old-repo-map.json"),
          allowedRepos: [path.join(base, "BookShelf")],
          worktreeRoot: path.join(base, "worktrees"),
          stateRoot: path.join(base, "state"),
          workspaceWriteEnabled: true,
          localCommitEnabled: true,
          remotePublishEnabled: true,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(plistPath, "old plist\n", { mode: 0o644 });
    let written = "";
    const result = applyFleetScannerInstall(
      {
        configPath,
        plistPath,
        config: {
          schemaVersion: 1,
          repoMapFile: path.join(base, "new-repo-map.json"),
          allowedRepos: [path.join(base, "BookShelf")],
          worktreeRoot: path.join(base, "worktrees"),
          stateRoot: path.join(base, "state"),
        },
        plistContents: "old plist\n",
        dryRun: false,
      },
      {
        commitAtomicFileWrite: (_targetPath: string, contents: string) => {
          written = contents;
        },
      },
    );

    expect(result).toMatchObject({ configApplied: true, plistApplied: false });
    expect(JSON.parse(written)).toMatchObject({ repoMapFile: path.join(base, "new-repo-map.json"), workspaceWriteEnabled: true, localCommitEnabled: true, remotePublishEnabled: true });
  });

  it("updates an existing Fleet scanner plist atomically after permission checks", async () => {
    const { applyFleetScannerInstall } = await importFleetInstaller();
    const base = await makeTempDir("replace-install");
    const configPath = path.join(base, "fleet-scanner.json");
    const plistPath = path.join(base, "com.koki.agent-kit.fleet-scanner.plist");
    await fs.writeFile(configPath, "old config\n", { mode: 0o600 });
    await fs.writeFile(plistPath, "old plist\n", { mode: 0o644 });
    const calls: string[] = [];
    const result = applyFleetScannerInstall(
      {
        configPath,
        plistPath,
        config: {
          schemaVersion: 1,
          repoMapFile: path.join(base, "repo-map.json"),
          allowedRepos: [path.join(base, "BookShelf")],
          worktreeRoot: path.join(base, "worktrees"),
          stateRoot: path.join(base, "state"),
        },
        plistContents: "new plist\n",
        dryRun: false,
      },
      {
        commitAtomicFileWrite: (targetPath: string) => {
          calls.push(targetPath);
        },
      },
    );
    expect(result).toMatchObject({ configApplied: true, plistApplied: true, partialApply: false });
    expect(calls).toEqual([configPath, plistPath]);
  });

  it("does not mutate consumer files during scan", async () => {
    const { runFleetScan } = await importFleetScanner();
    const fx = await fixtureRegistry();
    const marker = path.join(fx.bookshelf, "marker.txt");
    await fs.writeFile(marker, "before\n");
    const before = await fs.readFile(marker, "utf8");
    await runFleetScan({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", fx.bookshelf, "ACTIVE")]),
      dryRun: true,
      resolveRepoFromMap: () => fx.bookshelf,
      listOpenIssues: () => [issue(2, "2026-07-29T01:00:00.000Z")],
    });
    await expect(fs.readFile(marker, "utf8")).resolves.toBe(before);
  });
});
