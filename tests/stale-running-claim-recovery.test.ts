import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-stale-running-${prefix}-`));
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

const LEASE_START = "2026-09-06T15:48:02.356Z";
const LOCK_START = "2026-09-06T15:47:59.614Z";
const YOUNG_NOW = "2026-09-06T15:50:02.356Z";
const STALE_NOW = "2026-09-06T16:04:02.356Z";
const DEAD_PID = 89895;
const AGENT_LABELS = ["agent:ready", "agent:running", "agent:analyzed", "agent:blocked", "agent:failed"];

function analyzedBridge(issueNumber: number) {
  return {
    exitCode: 0,
    args: ["bridge", "--repo-key", "bookshelf", "--issue", String(issueNumber)],
    bridgePath: "bridge",
    result: {
      schemaVersion: 1,
      timestamp: "2026-09-06T16:05:00.000Z",
      repoKey: "bookshelf",
      issueNumber,
      dryRun: false,
      runnerExitCode: 0,
      result: "runner-exited-zero",
      cleanupResult: "removed",
      worktreePreserved: false,
      reasonCode: null,
    },
  };
}

async function importClaim() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/issue-scanner/claim.mjs");
}

async function importDispatchLock() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/issue-scanner/dispatch-lock.mjs");
}

async function importStaleRunning() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/issue-scanner/stale-running.mjs");
}

async function importRun() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/issue-scanner/run.mjs");
}

async function importDerive() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/telegram-notify/derive.mjs");
}

const PRE89_RUN_ID = "696e327f-0d6e-442d-b8af-963d712191bd";

/** Exact historical running-claim body from before PR #89 recovery fields existed. */
function pre89RunningClaim(overrides: Record<string, unknown> = {}) {
  return {
    state: "running",
    pid: DEAD_PID,
    createdAt: "2026-09-06T15:48:00.897Z",
    startedAt: LEASE_START,
    updatedAt: LEASE_START,
    runId: PRE89_RUN_ID,
    ...overrides,
  };
}

async function seedRawClaim(stateRoot: string, issueNumber: number, metadata: Record<string, unknown>) {
  const dir = path.join(stateRoot, "claims", "kyamada1928--BookShelf", `issue-${issueNumber}`);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, "claim.json"), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return dir;
}

async function seedClaim(options: {
  stateRoot: string;
  issueNumber?: number;
  state: "claimed" | "running";
  pid?: number;
  recoveryAttemptCount?: number;
}) {
  const { createIssueClaim, updateIssueClaim } = await importClaim();
  const issueNumber = options.issueNumber ?? 47;
  const created = createIssueClaim({
    stateRoot: options.stateRoot,
    githubRepo: "kyamada1928/BookShelf",
    issueNumber,
    runId: "696e327f-0d6e-442d-b8af-963d712191bd",
    now: new Date("2026-09-06T15:48:00.897Z"),
    pid: options.pid ?? DEAD_PID,
  });
  if (options.state === "claimed") return created;
  return updateIssueClaim({
    stateRoot: options.stateRoot,
    githubRepo: "kyamada1928/BookShelf",
    issueNumber,
    expectedRunId: created.metadata.runId,
    toState: "running",
    now: new Date(LEASE_START),
    patch: {
      startedAt: LEASE_START,
      ...(typeof options.recoveryAttemptCount === "number"
        ? { recoveryAttemptCount: options.recoveryAttemptCount }
        : {}),
    },
  });
}

async function seedLock(stateRoot: string, pid = DEAD_PID) {
  const { acquireDispatchLock } = await importDispatchLock();
  return acquireDispatchLock({
    stateRoot,
    runId: "696e327f-0d6e-442d-b8af-963d712191bd",
    now: new Date(LOCK_START),
    pid,
  });
}

function scannerHarness(options: {
  repo: string;
  stateRoot: string;
  map: string;
  labels: string[];
  listLabels?: string[];
  pullRequest?: boolean;
}) {
  let issueLabels = [...options.labels];
  const issuePayload = () => ({
    number: 47,
    state: "open",
    labels: (options.listLabels ?? issueLabels).map((name) => ({ name })),
    title: "secret",
    body: "secret-body",
    ...(options.pullRequest ? { pull_request: { url: "https://example.invalid/pr" } } : {}),
  });
  const execText = (command: string, args: string[], execOptions: { input?: string } = {}) => {
    if (command === "git" && args[0] === "remote") return "https://github.com/kyamada1928/BookShelf.git";
    if (command === "gh" && args[0] === "api" && args[1] === "user") return "user";
    if (command === "gh" && args[0] === "repo") {
      return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "WRITE" });
    }
    if (command === "gh" && args[0] === "api" && String(args[1]).includes("/labels")) {
      return JSON.stringify(AGENT_LABELS.map((name) => ({ name })));
    }
    if (command === "gh" && args[0] === "api" && String(args[1]).includes("issues?state=open")) {
      return JSON.stringify([issuePayload()]);
    }
    if (command === "gh" && args[0] === "api" && args[1] === "--method" && args[2] === "PATCH") {
      issueLabels = (JSON.parse(execOptions.input ?? "{}") as { labels: string[] }).labels;
      return "{}";
    }
    if (command === "gh" && args[0] === "api" && /issues\/47$/.test(String(args[1]))) {
      return JSON.stringify(issuePayload());
    }
    throw new Error(`unexpected ${command} ${args.join(" ")}`);
  };
  return {
    execText,
    env: {
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: options.map,
      AGENT_KIT_ALLOWED_REPOS: options.repo,
      AGENT_KIT_STATE_ROOT: options.stateRoot,
      NODE_ENV: "test",
    },
    labels: () => issueLabels,
  };
}

describe("stale running claim discovery", () => {
  it("waits while the owning scanner PID is alive", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("live");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    await seedClaim({ stateRoot, state: "running" });
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(STALE_NOW),
        isPidAlive: () => true,
      }),
    ).toMatchObject({ candidateFound: false, reasonCode: "no-eligible-issue" });
  });

  it("waits while a dead lease is younger than 15 minutes", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("young");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    await seedClaim({ stateRoot, state: "running" });
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(YOUNG_NOW),
        isPidAlive: () => false,
      }),
    ).toMatchObject({ candidateFound: false, reasonCode: "no-eligible-issue" });
  });

  it("finds a dead agent:running lease after 15 minutes", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("stale");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    await seedClaim({ stateRoot, state: "running" });
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(STALE_NOW),
        isPidAlive: () => false,
      }),
    ).toMatchObject({
      candidateFound: true,
      candidateIssueNumber: 47,
      reasonCode: "stale-running-claim-found",
    });
  });

  it("does not steal a write-owned issue", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("write");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    await seedClaim({ stateRoot, state: "running" });
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(STALE_NOW),
        isPidAlive: () => false,
        writeClaimExists: () => true,
      }),
    ).toMatchObject({ candidateFound: false });
  });

  it("discovers a pre-#89 running claim that has no recovery fields", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("pre89");
    const stateRoot = path.join(base, "state");
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    const events: Array<{ event: string; issueNumber?: number; runId?: string; reason?: string }> = [];
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(STALE_NOW),
        isPidAlive: () => false,
        onEvent: (event: { event: string }) => events.push(event),
      }),
    ).toMatchObject({
      candidateFound: true,
      candidateIssueNumber: 47,
      reasonCode: "stale-running-claim-found",
      claim: { issueNumber: 47, state: "running", runId: PRE89_RUN_ID, pid: DEAD_PID },
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "stale-running-candidate",
          repository: "kyamada1928/BookShelf",
          issueNumber: 47,
          runId: PRE89_RUN_ID,
        }),
      ]),
    );
  });

  it("still discovers issue 47 when a sibling claim has unknown write-only fields", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("sibling");
    const stateRoot = path.join(base, "state");
    await seedRawClaim(stateRoot, 18, {
      schemaVersion: 1,
      runId: "m15-poc-readonly-4",
      state: "analyzed",
      issueNumber: 18,
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      approvalContextDigest: "m15-poc-digest-4",
      reasonCode: "m15-poc-analyzed",
    });
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [
          { number: 18, state: "open", labels: [{ name: "agent:analyzed" }] },
          { number: 47, state: "open", labels: [{ name: "agent:running" }] },
        ],
        now: new Date(STALE_NOW),
        isPidAlive: () => false,
      }),
    ).toMatchObject({ candidateFound: true, candidateIssueNumber: 47 });
  });

  it("emits live-worker and young-lease events without selecting those claims", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("events");
    const stateRoot = path.join(base, "state");
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    const liveEvents: Array<{ event: string }> = [];
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(STALE_NOW),
        isPidAlive: () => true,
        onEvent: (event: { event: string }) => liveEvents.push(event),
      }),
    ).toMatchObject({ candidateFound: false });
    expect(liveEvents).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: "stale-running-live-worker", issueNumber: 47 })]),
    );

    const youngEvents: Array<{ event: string }> = [];
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(YOUNG_NOW),
        isPidAlive: () => false,
        onEvent: (event: { event: string }) => youngEvents.push(event),
      }),
    ).toMatchObject({ candidateFound: false });
    expect(youngEvents).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: "stale-running-young-lease", issueNumber: 47 })]),
    );
  });

  it("treats a later GitHub lifecycle as a reconcile candidate instead of dropping the claim", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("analyzed");
    const stateRoot = path.join(base, "state");
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:analyzed" }] }],
        now: new Date(STALE_NOW),
        isPidAlive: () => false,
      }),
    ).toMatchObject({ candidateFound: true, candidateIssueNumber: 47, reasonCode: "stale-running-claim-found" });
  });

  it("treats an already-open pull request as a reconcile candidate", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("pr");
    const stateRoot = path.join(base, "state");
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:pr-open" }], pull_request: { url: "https://example.invalid/pr" } }],
        now: new Date(STALE_NOW),
        isPidAlive: () => false,
      }),
    ).toMatchObject({ candidateFound: true, candidateIssueNumber: 47 });
  });

  it("does not inspect running claims for a different repository identity", async () => {
    const { findStaleRunningIssue } = await importStaleRunning();
    const base = await makeTempDir("other");
    const stateRoot = path.join(base, "state");
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    expect(
      findStaleRunningIssue({
        stateRoot,
        githubRepo: "kyamada1928/idea-foundry",
        items: [{ number: 47, state: "open", labels: [{ name: "agent:running" }] }],
        now: new Date(STALE_NOW),
        isPidAlive: () => false,
      }),
    ).toMatchObject({ candidateFound: false });
  });
});

describe("dispatch lock stale recovery", () => {
  it("recovers a dead lock after 15 minutes and refuses live, young, and unclear PIDs", async () => {
    const { acquireDispatchLock, dispatchLockPresent, tryRecoverStaleDispatchLock } = await importDispatchLock();
    const base = await makeTempDir("lock");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    acquireDispatchLock({ stateRoot, runId: "dead", now: new Date(LOCK_START), pid: DEAD_PID });

    expect(
      tryRecoverStaleDispatchLock(stateRoot, {
        now: new Date(YOUNG_NOW),
        isPidAlive: () => false,
      }).reason,
    ).toBe("too-young");
    expect(
      tryRecoverStaleDispatchLock(stateRoot, {
        now: new Date(STALE_NOW),
        isPidAlive: () => true,
      }).reason,
    ).toBe("pid-alive");
    expect(
      tryRecoverStaleDispatchLock(stateRoot, {
        now: new Date(STALE_NOW),
        isPidAlive: () => null,
      }).reason,
    ).toBe("pid-unclear");
    expect(() =>
      acquireDispatchLock({
        stateRoot,
        runId: "next",
        now: new Date(STALE_NOW),
        pid: 1,
        recoverStale: true,
        isPidAlive: () => null,
      }),
    ).toThrow(/already held/);

    const recovered = acquireDispatchLock({
      stateRoot,
      runId: "next",
      now: new Date(STALE_NOW),
      pid: 1,
      recoverStale: true,
      isPidAlive: () => false,
    });
    expect(recovered.metadata.runId).toBe("next");
    recovered.release();
    expect(dispatchLockPresent(stateRoot)).toBe(false);
  });
});

describe("issue scanner resume of dead agent:running", () => {
  it("does not resume while another scan still holds a live lock", async () => {
    const { runIssueScan, ScannerError } = await importRun();
    const base = await makeTempDir("held");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedClaim({ stateRoot, state: "running" });
    await seedLock(stateRoot, 111);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:running"] });
    expect(() =>
      runIssueScan({
        repoKey: "bookshelf",
        env: harness.env,
        execText: harness.execText,
        invokeBridge: () => analyzedBridge(47),
        now: () => new Date(STALE_NOW),
        runId: "resume-live",
        isPidAlive: () => true,
      }),
    ).toThrow(ScannerError);
  });

  it("resumes a dead running claim exactly once after the lease expires", async () => {
    const { runIssueScan } = await importRun();
    const { readClaimMetadata, claimPath } = await importClaim();
    const base = await makeTempDir("resume");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedClaim({ stateRoot, state: "running" });
    await seedLock(stateRoot);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:running"] });
    const bridgeCalls: number[] = [];
    const first = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => {
        bridgeCalls.push(1);
        return analyzedBridge(47);
      },
      now: () => new Date(STALE_NOW),
      runId: "resume-1",
      isPidAlive: () => false,
    });
    expect(first).toMatchObject({
      candidateIssueNumber: 47,
      reasonCode: "issue-analyzed",
      claimState: "analyzed",
      claimCreated: false,
      bridgeInvoked: true,
    });
    expect(bridgeCalls).toHaveLength(1);
    expect(harness.labels()).toEqual(["agent:analyzed"]);
    const claim = readClaimMetadata(claimPath(stateRoot, "kyamada1928", "BookShelf", 47));
    expect(claim.state).toBe("analyzed");
    expect(claim.recoveryAttemptCount).toBe(1);
    await expect(fs.stat(path.join(stateRoot, "locks", "scanner.lock"))).rejects.toThrow();

    const second = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => {
        bridgeCalls.push(2);
        return analyzedBridge(47);
      },
      now: () => new Date("2026-09-06T16:10:00.000Z"),
      runId: "resume-2",
      isPidAlive: () => false,
    });
    expect(second).toMatchObject({ reasonCode: "no-eligible-issue", claimCreated: false });
    expect(bridgeCalls).toHaveLength(1);
  });

  it("resumes a claimed-but-unpersisted running worker and then invokes Codex once", async () => {
    const { runIssueScan } = await importRun();
    const base = await makeTempDir("claimed");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedClaim({ stateRoot, state: "claimed" });
    await seedLock(stateRoot);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:ready"] });
    const first = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => analyzedBridge(47),
      now: () => new Date(STALE_NOW),
      runId: "resume-claimed",
      isPidAlive: () => false,
    });
    expect(first).toMatchObject({
      candidateIssueNumber: 47,
      reasonCode: "issue-analyzed",
      claimCreated: false,
      bridgeInvoked: true,
    });
    expect(harness.labels()).toEqual(["agent:analyzed"]);
  });

  it("fails closed to agent:failed and a Telegram failed event after bounded retries", async () => {
    const { runIssueScan } = await importRun();
    const { deriveTelegramNotificationEvent } = await importDerive();
    const { readClaimMetadata, claimPath } = await importClaim();
    const base = await makeTempDir("exhausted");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedClaim({ stateRoot, state: "running", recoveryAttemptCount: 3 });
    await seedLock(stateRoot);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:running"] });
    const result = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => {
        throw new Error("Codex must not launch after recovery is exhausted");
      },
      now: () => new Date(STALE_NOW),
      runId: "resume-exhausted",
      isPidAlive: () => false,
    });
    expect(result).toMatchObject({
      reasonCode: "stale-running-unrecoverable",
      claimState: "failed",
      bridgeInvoked: false,
    });
    expect(harness.labels()).toEqual(["agent:failed"]);
    const claim = readClaimMetadata(claimPath(stateRoot, "kyamada1928", "BookShelf", 47));
    const event = deriveTelegramNotificationEvent({
      repoKey: "bookshelf",
      githubRepo: "kyamada1928/BookShelf",
      issue: { number: 47, state: "OPEN", labels: ["agent:failed"], isPullRequest: false },
      readOnlyClaim: claim,
      writeClaim: null,
    });
    expect(event).toMatchObject({ eventType: "failed", reasonCode: "stale-running-unrecoverable" });
  });

  it("rebinds a pre-#89 running claim and initializes missing resumeAttempts to 1", async () => {
    const { runIssueScan } = await importRun();
    const { readClaimMetadata, claimPath } = await importClaim();
    const base = await makeTempDir("pre89-resume");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedRawClaim(stateRoot, 47, pre89RunningClaim({ resumeAttempts: null, lastError: null }));
    await seedLock(stateRoot);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:running"] });
    const events: Array<{ event: string }> = [];
    const first = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => analyzedBridge(47),
      now: () => new Date(STALE_NOW),
      runId: "resume-pre89",
      isPidAlive: () => false,
      onStaleRunningEvent: (event: { event: string }) => events.push(event),
    });
    expect(first).toMatchObject({
      candidateIssueNumber: 47,
      reasonCode: "issue-analyzed",
      claimCreated: false,
      bridgeInvoked: true,
    });
    const claim = readClaimMetadata(claimPath(stateRoot, "kyamada1928", "BookShelf", 47));
    expect(claim.recoveryAttemptCount).toBe(1);
    expect(claim.runId).toBe(PRE89_RUN_ID);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "stale-running-recovering", issueNumber: 47 }),
        expect.objectContaining({ event: "stale-running-recovered", issueNumber: 47 }),
      ]),
    );
  });

  it("reconciles a stale running claim whose Issue left agent:running without rerunning Codex", async () => {
    const { runIssueScan } = await importRun();
    const { readClaimMetadata, claimPath } = await importClaim();
    const base = await makeTempDir("reconcile-analyzed");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    await seedLock(stateRoot);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:analyzed"] });
    const result = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => {
        throw new Error("Codex must not launch when GitHub already left agent:running");
      },
      now: () => new Date(STALE_NOW),
      runId: "resume-analyzed",
      isPidAlive: () => false,
    });
    expect(result).toMatchObject({
      candidateIssueNumber: 47,
      reasonCode: "issue-analyzed",
      claimState: "analyzed",
      bridgeInvoked: false,
    });
    expect(readClaimMetadata(claimPath(stateRoot, "kyamada1928", "BookShelf", 47)).state).toBe("analyzed");
  });

  it("reconciles a stale running claim after a pull request already exists", async () => {
    const { runIssueScan } = await importRun();
    const { readClaimMetadata, claimPath } = await importClaim();
    const base = await makeTempDir("reconcile-pr");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedRawClaim(stateRoot, 47, pre89RunningClaim());
    await seedLock(stateRoot);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:pr-open"], pullRequest: true });
    const result = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => {
        throw new Error("Codex must not launch after a pull request exists");
      },
      now: () => new Date(STALE_NOW),
      runId: "resume-pr",
      isPidAlive: () => false,
    });
    expect(result).toMatchObject({
      candidateIssueNumber: 47,
      reasonCode: "stale-running-reconciled-pr-open",
      bridgeInvoked: false,
    });
    expect(readClaimMetadata(claimPath(stateRoot, "kyamada1928", "BookShelf", 47)).state).toBe("analyzed");
  });

  it("treats historical resumeAttempts=3 as exhausted without launching Codex", async () => {
    const { runIssueScan } = await importRun();
    const base = await makeTempDir("pre89-exhausted");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    await seedRawClaim(stateRoot, 47, pre89RunningClaim({ resumeAttempts: 3 }));
    await seedLock(stateRoot);
    const harness = scannerHarness({ repo, stateRoot, map, labels: ["agent:running"] });
    const result = runIssueScan({
      repoKey: "bookshelf",
      env: harness.env,
      execText: harness.execText,
      invokeBridge: () => {
        throw new Error("Codex must not launch after historical resumeAttempts are exhausted");
      },
      now: () => new Date(STALE_NOW),
      runId: "resume-pre89-exhausted",
      isPidAlive: () => false,
    });
    expect(result).toMatchObject({
      reasonCode: "stale-running-unrecoverable",
      claimState: "failed",
      bridgeInvoked: false,
    });
  });
});
