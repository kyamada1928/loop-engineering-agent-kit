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

async function importFleetLiveE2E() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-live-e2e/validation.mjs");
}

async function importClaim() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/issue-scanner/claim.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-live-e2e-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function repository(repoKey: string, identity: string, localPath: string, state = "ACTIVE") {
  const [owner, repo] = identity.split("/");
  return {
    repoKey,
    owner,
    repo,
    identity,
    local: {
      path: localPath,
      realPath: fsSync.existsSync(localPath) ? fsSync.realpathSync(localPath) : path.resolve(localPath),
    },
    defaultBranch: "main",
    state,
    discoveredAt: "2026-07-30T00:00:00.000Z",
    activatedAt: state === "ACTIVE" ? "2026-07-30T00:00:00.000Z" : null,
    lastHealthCheckAt: null,
    reasonCode: state === "BLOCKED" ? "DIRTY_CANONICAL_CHECKOUT" : null,
  };
}

function issue(number: number, createdAt: string, labels = ["agent:ready"]) {
  return {
    number,
    state: "open",
    labels: labels.map((name) => ({ name })),
    created_at: createdAt,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("L-8 Fleet multi-repository live E2E validation", () => {
  it("requires two ACTIVE repositories for PASS and reports the exact second-repo blocker", async () => {
    const { evaluateFleetLiveE2EReadiness } = await importFleetLiveE2E();
    const base = await makeTempDir("readiness");
    const bookshelf = path.join(base, "BookShelf");
    const mapalbum = path.join(base, "MapAlbum");
    await fs.mkdir(bookshelf, { recursive: true });
    await fs.mkdir(mapalbum, { recursive: true });
    const result = evaluateFleetLiveE2EReadiness({
      registry: {
        schemaVersion: 1,
        repositories: [
          repository("bookshelf", "kyamada1928/BookShelf", bookshelf, "ACTIVE"),
          repository("mapalbum", "kyamada1928/MapAlbum", mapalbum, "BLOCKED"),
        ],
      },
      discovery: { discovered: 14, eligible: 2 },
    });
    expect(result).toMatchObject({
      pass: false,
      reasonCode: "NO_SECOND_SAFE_ACTIVE_REPOSITORY",
      activeCount: 1,
      blockedCount: 1,
      fleetRoadmapComplete: false,
    });
  });

  it("proves same issue numbers are isolated by repository in claims and scanner dispatch", async () => {
    const { createIssueClaim, claimPath } = await importClaim();
    const { runFleetScan } = await importFleetScanner();
    const { assertMultiRepoIsolation } = await importFleetLiveE2E();
    const base = await makeTempDir("isolation");
    const stateRoot = path.join(base, "state");
    const alpha = path.join(base, "Alpha");
    const beta = path.join(base, "Beta");
    await fs.mkdir(alpha, { recursive: true });
    await fs.mkdir(beta, { recursive: true });
    const alphaClaim = createIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/Alpha",
      issueNumber: 19,
      runId: "alpha-run",
      now: new Date("2026-07-30T00:00:00.000Z"),
      pid: 1001,
    });
    const betaClaim = createIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/Beta",
      issueNumber: 19,
      runId: "beta-run",
      now: new Date("2026-07-30T00:00:01.000Z"),
      pid: 1002,
    });
    const dispatched: Array<{ repoKey: string; issueNumber?: number }> = [];
    const scan = await runFleetScan({
      registry: {
        schemaVersion: 1,
        repositories: [
          repository("alpha", "kyamada1928/Alpha", alpha, "ACTIVE"),
          repository("beta", "kyamada1928/Beta", beta, "ACTIVE"),
        ],
      },
      resolveRepoFromMap: (repoKey: string) => (repoKey === "alpha" ? alpha : beta),
      listOpenIssues: ({ githubRepo }: { githubRepo: string }) =>
        githubRepo.endsWith("/Alpha")
          ? [issue(19, "2026-07-30T00:02:00.000Z")]
          : [issue(19, "2026-07-30T00:01:00.000Z")],
      runIssueScan: (options: { repoKey: string; issueNumber?: number }) => {
        dispatched.push(options);
        return { reasonCode: "issue-analyzed" };
      },
    });
    const isolation = assertMultiRepoIsolation({
      claims: [
        { repository: "kyamada1928/Alpha", issueNumber: 19, path: alphaClaim.path, runId: alphaClaim.metadata.runId },
        { repository: "kyamada1928/Beta", issueNumber: 19, path: betaClaim.path, runId: betaClaim.metadata.runId },
      ],
      worktreePaths: [
        path.join(base, "worktrees", "kyamada1928--Alpha", "write", "issue-19", "alpha-run"),
        path.join(base, "worktrees", "kyamada1928--Beta", "write", "issue-19", "beta-run"),
      ],
      notificationKeys: ["kyamada1928--Alpha:issue-19:alpha-run", "kyamada1928--Beta:issue-19:beta-run"],
    });
    expect(claimPath(stateRoot, "kyamada1928", "Alpha", 19)).not.toBe(
      claimPath(stateRoot, "kyamada1928", "Beta", 19),
    );
    expect(scan).toMatchObject({
      selectedRepoKey: "beta",
      selectedIssueNumber: 19,
      dispatchInvoked: true,
      reasonCode: "dispatched",
    });
    expect(dispatched).toHaveLength(1);
    expect(isolation).toMatchObject({
      claimIsolation: true,
      worktreeIsolation: true,
      notificationIsolation: true,
      crossTalk: false,
    });
  });

  it("summarizes restart recovery without treating pending claims or terminal issues as new work", async () => {
    const { evaluateRecoveryStatus } = await importFleetLiveE2E();
    const recovery = evaluateRecoveryStatus({
      scannerBefore: { loaded: true, label: "com.koki.agent-kit.fleet-scanner", intervalSeconds: 300, lastExitCode: 0 },
      scannerAfter: { loaded: true, label: "com.koki.agent-kit.fleet-scanner", intervalSeconds: 300, lastExitCode: 0 },
      gatewayBefore: { healthy: true },
      gatewayAfter: { healthy: true },
      registryBefore: {
        active: ["kyamada1928/BookShelf", "kyamada1928/Alpha"],
        blocked: ["kyamada1928/MapAlbum"],
      },
      registryAfter: {
        active: ["kyamada1928/BookShelf", "kyamada1928/Alpha"],
        blocked: ["kyamada1928/MapAlbum"],
      },
      claims: [
        { repository: "kyamada1928/BookShelf", issueNumber: 8, state: "running" },
        { repository: "kyamada1928/Alpha", issueNumber: 8, state: "merged" },
      ],
      dispatchAttempts: [
        { repository: "kyamada1928/BookShelf", issueNumber: 8 },
      ],
      terminalIssues: [{ repository: "kyamada1928/Alpha", issueNumber: 8 }],
    });
    expect(recovery).toMatchObject({
      scannerRestart: true,
      gatewayRestart: true,
      registryPersistence: true,
      claimPersistence: true,
      duplicatePrevention: true,
      terminalReprocessing: false,
    });
  });
});
