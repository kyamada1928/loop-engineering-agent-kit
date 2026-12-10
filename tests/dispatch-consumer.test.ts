import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error scripts are ESM JavaScript; this test verifies runtime exports.
import { normalizeDispatchState } from "../scripts/dispatch-consumer/state.mjs";

const tempDirs: string[] = [];

async function importConsumer() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/dispatch-consumer/consumer.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-dispatch-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function repo(repoKey: string, identity: string, localPath: string, state = "ACTIVE") {
  const [owner, name] = identity.split("/");
  return {
    repoKey,
    owner,
    repo: name,
    identity,
    local: { path: localPath, realPath: fsSync.existsSync(localPath) ? fsSync.realpathSync(localPath) : path.resolve(localPath) },
    defaultBranch: "main",
    state,
    discoveredAt: "2026-07-30T00:00:00.000Z",
    activatedAt: state === "ACTIVE" ? "2026-07-30T00:00:00.000Z" : null,
    lastHealthCheckAt: null,
    reasonCode: state === "BLOCKED" ? "DIRTY_CANONICAL_CHECKOUT" : null,
  };
}

function registry(repositories: ReturnType<typeof repo>[]) {
  return { schemaVersion: 1, repositories };
}

async function writeDispatch(stateRoot: string, owner: string, name: string, issue: number, key = "dispatch") {
  const file = path.join(stateRoot, "dispatch-requests", `${owner}--${name}`, `issue-${issue}`, `${key}.json`);
  await writeJson(file, {
    schemaVersion: 1,
    createdAt: "2026-07-30T10:28:56.201Z",
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber: issue,
    source: "telegram-action",
    nonExecutableTestMarker: false,
  });
  return file;
}

async function writeAction(stateRoot: string, owner: string, name: string, issue: number, state = "consumed", resultAction = "approve") {
  await writeJson(path.join(stateRoot, "notifications", "actions", "aa", `${owner}-${name}-${issue}`, "interaction.json"), {
    schemaVersion: 1,
    interactionId: `${owner}-${name}-${issue}`,
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber: issue,
    state,
    resultAction,
    allowedActions: ["approve"],
    tokenDigest: "a".repeat(64),
    createdAt: "2026-07-30T10:19:20.456Z",
    consumedAt: state === "consumed" ? "2026-07-30T10:28:56.202Z" : undefined,
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("durable dispatch consumer", () => {
  it("shares missing-state normalization while keeping reconciled terminal", () => {
    expect(normalizeDispatchState({ schemaVersion: 1 })).toEqual({ serializedState: "MISSING", effectiveState: "pending", terminal: false });
    expect(normalizeDispatchState({ schemaVersion: 1, state: "reconciled" })).toEqual({ serializedState: "reconciled", effectiveState: "reconciled", terminal: true });
  });

  it("never redispatches a reconciled legacy artifact", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("reconciled-legacy");
    const stateRoot = path.join(base, "state");
    const file = path.join(stateRoot, "dispatch-requests", "kyamada1928--idea-foundry", "issue-4", "legacy.json");
    await writeJson(file, { schemaVersion: 1, state: "reconciled", repositoryOwner: "kyamada1928", repositoryName: "idea-foundry", issueNumber: 4, createdAt: "2026-07-30T07:03:05.000Z" });
    let pipelineCalls = 0;
    await expect(consumeOneDispatchRequest({ stateRoot, runWritePipeline: async () => { pipelineCalls += 1; return { result: "unexpected" }; } })).resolves.toMatchObject({ result: "no-pending-dispatch" });
    expect(pipelineCalls).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8")).state).toBe("reconciled");
  });

  it("rechecks the durable dispatch after acquiring the shared lifecycle lock", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("reconcile-race");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 4, "legacy");
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 4);
    let signalClassifying!: () => void;
    let releaseIssueRead!: () => void;
    const classifying = new Promise<void>((resolve) => { signalClassifying = resolve; });
    const issueRead = new Promise<void>((resolve) => { releaseIssueRead = resolve; });
    let pipelineCalls = 0;
    const consumed = consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: async () => {
        signalClassifying();
        await issueRead;
        return { state: "OPEN", labels: [{ name: "agent:write-approved" }] };
      },
      writeClaimExists: () => false,
      runWritePipeline: async () => { pipelineCalls += 1; return { result: "pr-open" }; },
    });
    await classifying;
    await writeJson(file, { ...JSON.parse(await fs.readFile(file, "utf8")), state: "reconciled" });
    releaseIssueRead();
    await expect(consumed).resolves.toMatchObject({ result: "blocked", reasonCode: "dispatch-state-changed" });
    expect(pipelineCalls).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8")).state).toBe("reconciled");
    expect(fsSync.existsSync(`${file}.lifecycle.lock`)).toBe(false);
  });

  it("blocks if a dispatch changes after classification even when its effective state remains pending", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("same-state-race");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 4, "legacy");
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 4);
    let signalClassifying!: () => void;
    let releaseIssueRead!: () => void;
    const classifying = new Promise<void>((resolve) => { signalClassifying = resolve; });
    const issueRead = new Promise<void>((resolve) => { releaseIssueRead = resolve; });
    let pipelineCalls = 0;
    const consumed = consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: async () => {
        signalClassifying();
        await issueRead;
        return { state: "OPEN", labels: [{ name: "agent:write-approved" }] };
      },
      writeClaimExists: () => false,
      runWritePipeline: async () => { pipelineCalls += 1; return { result: "pr-open" }; },
    });
    await classifying;
    const dispatch = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...dispatch, correlationId: "changed-after-classification" });
    releaseIssueRead();
    await expect(consumed).resolves.toMatchObject({ result: "blocked", reasonCode: "dispatch-state-changed" });
    expect(pipelineCalls).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8")).correlationId).toBe("changed-after-classification");
  });

  it("reconciles an intentionally abandoned approved dispatch before write starts", async () => {
    const { reconcileApprovedDispatch, consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("reconcile");
    const shelf = path.join(base, "BookShelf");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(shelf, { recursive: true });
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const dispatchFile = await writeDispatch(stateRoot, "kyamada1928", "BookShelf", 18, "old-poc");
    await writeAction(stateRoot, "kyamada1928", "BookShelf", 18);
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7, "current");
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    const transitions: Array<{ remove: string; add: string; reasonCode: string }> = [];

    const reconciliation = await reconcileApprovedDispatch({
      stateRoot,
      repoKey: "bookshelf",
      issueNumber: 18,
      reasonCode: "abandoned-poc",
      registry: registry([
        repo("bookshelf", "kyamada1928/BookShelf", shelf, "ACTIVE"),
        repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE"),
      ]),
      env: {},
      resolveRepoFromMap: () => shelf,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
      writeClaimExists: () => false,
      hasActiveExecution: () => false,
      transitionLabels: async (patch: { remove: string; add: string; reasonCode: string }) => {
        transitions.push(patch);
      },
    });

    expect(reconciliation).toMatchObject({
      result: "reconciled",
      repoKey: "bookshelf",
      issueNumber: 18,
      disposition: "abandoned",
      writeExecuted: false,
    });
    expect(transitions).toEqual([expect.objectContaining({ remove: "agent:write-approved", add: "agent:blocked", reasonCode: "abandoned-poc" })]);
    const dispatch = JSON.parse(await fs.readFile(dispatchFile, "utf8"));
    expect(dispatch).toMatchObject({
      state: "abandoned",
      disposition: "abandoned",
      dispositionReasonCode: "abandoned-poc",
      previousState: "pending",
    });

    const calls: Array<{ repoKey: string; issueNumber: number }> = [];
    await expect(
      consumeOneDispatchRequest({
        stateRoot,
        registry: registry([
          repo("bookshelf", "kyamada1928/BookShelf", shelf, "ACTIVE"),
          repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE"),
        ]),
        env: {},
        resolveRepoFromMap: (repoKey: string) => (repoKey === "bookshelf" ? shelf : idea),
        getIssue: ({ issueNumber }: { issueNumber: number }) =>
          issueNumber === 18
            ? { state: "OPEN", labels: [{ name: "agent:blocked" }] }
            : { state: "OPEN", labels: [{ name: "agent:write-approved" }] },
        writeClaimExists: () => false,
        runWritePipeline: async (input: { repoKey: string; issueNumber: number }) => {
          calls.push(input);
          return { result: "pr-open", runId: "run-7" };
        },
      }),
    ).resolves.toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 7 });
    expect(calls).toEqual([expect.objectContaining({ repoKey: "idea-foundry", issueNumber: 7 })]);
  });

  it("refuses approved dispatch reconciliation after write execution has started", async () => {
    const { reconcileApprovedDispatch } = await importConsumer();
    const base = await makeTempDir("reconcile-closed");
    const shelf = path.join(base, "BookShelf");
    await fs.mkdir(shelf, { recursive: true });
    const stateRoot = path.join(base, "state");
    await writeDispatch(stateRoot, "kyamada1928", "BookShelf", 18, "old-poc");
    await writeAction(stateRoot, "kyamada1928", "BookShelf", 18);

    await expect(
      reconcileApprovedDispatch({
        stateRoot,
        repoKey: "bookshelf",
        issueNumber: 18,
        reasonCode: "abandoned-poc",
        registry: registry([repo("bookshelf", "kyamada1928/BookShelf", shelf, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => shelf,
        getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
        writeClaimExists: () => true,
        transitionLabels: async () => {},
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "write-claim-exists" });

    await expect(
      reconcileApprovedDispatch({
        stateRoot,
        repoKey: "bookshelf",
        issueNumber: 18,
        reasonCode: "abandoned-poc",
        registry: registry([repo("bookshelf", "kyamada1928/BookShelf", shelf, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => shelf,
        getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
        writeClaimExists: () => false,
        hasActiveExecution: () => true,
        transitionLabels: async () => {},
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "active-execution" });
  });

  it("consumes a valid approved dispatch request without requiring agent:ready", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("valid");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    const calls: Array<{ repoKey: string; issueNumber: number }> = [];

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
      writeClaimExists: () => false,
      runWritePipeline: async (input: { repoKey: string; issueNumber: number }) => {
        calls.push(input);
        return { result: "pr-open", runId: "run-1" };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 7 });
    expect(calls).toEqual([expect.objectContaining({ repoKey: "idea-foundry", issueNumber: 7 })]);
  });

  it("validates dispatch lifecycle by fetching the exact Issue instead of relying on list membership", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("exact-issue");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    const endpoints: string[] = [];

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      writeClaimExists: () => false,
      execText: (_command: string, args: string[]) => {
        endpoints.push(args.join(" "));
        if (args[0] === "api" && args[1] === "repos/kyamada1928/idea-foundry/issues/7") {
          return JSON.stringify({ number: 7, state: "open", labels: [{ name: "agent:write-approved" }] });
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      },
      runWritePipeline: async () => ({ result: "pr-open", runId: "run-7" }),
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 7 });
    expect(endpoints).toContain("api repos/kyamada1928/idea-foundry/issues/7");
    expect(endpoints.some((endpoint) => endpoint.includes("issues?state=open"))).toBe(false);
  });

  it("retries a transient Issue fetch failure and continues when the Issue is open", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("fetch-retry-open");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    let fetchAttempts = 0;
    let pipelineCalls = 0;

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      writeClaimExists: () => false,
      execText: () => {
        fetchAttempts += 1;
        if (fetchAttempts === 1) throw Object.assign(new Error("HTTP 502 Bad Gateway"), { status: 502 });
        return JSON.stringify({ number: 7, state: "open", labels: [{ name: "agent:write-approved" }] });
      },
      retryBackoffMs: () => 0,
      runWritePipeline: async () => {
        pipelineCalls += 1;
        return { result: "pr-open", runId: "run-7" };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 7 });
    expect(fetchAttempts).toBe(2);
    expect(pipelineCalls).toBe(1);
  });

  it("classifies exhausted transient Issue fetch failure without starting an attempt", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("fetch-failed");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    let fetchAttempts = 0;
    let pipelineCalls = 0;

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      writeClaimExists: () => false,
      execText: () => {
        fetchAttempts += 1;
        throw Object.assign(new Error("network timeout"), { status: 503 });
      },
      retryBackoffMs: () => 0,
      runWritePipeline: async () => {
        pipelineCalls += 1;
        return { result: "pr-open", runId: "run-7" };
      },
    });

    expect(result).toMatchObject({ result: "blocked", reasonCode: "issue-fetch-failed" });
    expect(fetchAttempts).toBe(3);
    expect(pipelineCalls).toBe(0);
    const dispatch = JSON.parse(await fs.readFile(file, "utf8"));
    expect(dispatch).toMatchObject({
      lastResult: "dispatch-blocked",
      lastReasonCode: "issue-fetch-failed",
      issueFetch: {
        reasonCode: "issue-fetch-failed",
        attempts: 3,
        status: 503,
      },
    });
    expect(dispatch.state).toBe("pending");
  });

  it("distinguishes closed, missing, and malformed Issue fetch outcomes", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("fetch-outcomes");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });

    const closedRoot = path.join(base, "closed-state");
    await writeDispatch(closedRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(closedRoot, "kyamada1928", "idea-foundry", 7);
    await expect(
      consumeOneDispatchRequest({
        stateRoot: closedRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => idea,
        execText: () => JSON.stringify({ number: 7, state: "closed", labels: [{ name: "agent:write-approved" }] }),
        writeClaimExists: () => false,
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "issue-not-open" });

    const missingRoot = path.join(base, "missing-state");
    await writeDispatch(missingRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(missingRoot, "kyamada1928", "idea-foundry", 7);
    await expect(
      consumeOneDispatchRequest({
        stateRoot: missingRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => idea,
        execText: () => {
          throw new Error("HTTP 404 Not Found");
        },
        retryBackoffMs: () => 0,
        writeClaimExists: () => false,
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "issue-not-found" });

    const malformedRoot = path.join(base, "malformed-state");
    await writeDispatch(malformedRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(malformedRoot, "kyamada1928", "idea-foundry", 7);
    await expect(
      consumeOneDispatchRequest({
        stateRoot: malformedRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => idea,
        execText: () => "{not-json",
        retryBackoffMs: () => 0,
        writeClaimExists: () => false,
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "issue-fetch-invalid-response" });
  });

  it("retries a processing dispatch that has no write claim after an interrupted pre-claim handoff", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("processing-retry");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "processing", processingStartedAt: "2026-07-30T14:43:47.630Z" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    let calls = 0;

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
      writeClaimExists: () => false,
      runWritePipeline: async () => {
        calls += 1;
        return { result: "pr-open", runId: "run-7" };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 7 });
    expect(calls).toBe(1);
  });

  it("resumes a processing dispatch that already owns a clean pre-implementation claim", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("processing-claim-resume");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "processing", processingStartedAt: "2026-07-30T16:04:17.700Z" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);
    const calls: Array<{ repoKey: string; issueNumber: number; resumeRunId?: string }> = [];

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:implementing" }] }),
      writeClaimExists: () => true,
      evaluateInterruptedAttempt: () => ({ resumable: true, runId: "run-9" }),
      runWritePipeline: async (input: { repoKey: string; issueNumber: number; resumeRunId?: string }) => {
        calls.push(input);
        return { result: "pr-open", runId: "run-9" };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 9 });
    expect(calls).toEqual([expect.objectContaining({ repoKey: "idea-foundry", issueNumber: 9, resumeRunId: "run-9" })]);
  });

  it("resumes a pending dispatch that already owns a safe interrupted claim after a transient lock conflict", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("pending-claim-resume");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "pending", lastResult: "pipeline-error", lastReasonCode: "global-execution-lock-conflict" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);
    const calls: Array<{ repoKey: string; issueNumber: number; resumeRunId?: string }> = [];

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:implementing" }] }),
      writeClaimExists: () => true,
      evaluateInterruptedAttempt: () => ({ resumable: true, runId: "run-9" }),
      runWritePipeline: async (input: { repoKey: string; issueNumber: number; resumeRunId?: string }) => {
        calls.push(input);
        return { result: "pr-open", runId: "run-9" };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 9 });
    expect(calls).toEqual([expect.objectContaining({ repoKey: "idea-foundry", issueNumber: 9, resumeRunId: "run-9" })]);
  });

  it("continues a processing dispatch that already owns an implemented-pending-commit claim", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("processing-implemented-claim");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "processing", lastResult: "pipeline-error", lastReasonCode: "local-commit-disabled" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);
    const calls: Array<{ repoKey: string; issueNumber: number; resumeRunId?: string }> = [];

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:implementing" }] }),
      writeClaimExists: () => true,
      readWriteClaim: () => ({
        state: "implemented",
        reasonCode: "implemented-pending-commit",
        executionStage: "implementation-completed",
        runId: "run-9",
        repositoryOwner: "kyamada1928",
        repositoryName: "idea-foundry",
        issueNumber: 9,
      }),
      evaluateInterruptedAttempt: () => {
        throw new Error("pre-implementation resume should not be used");
      },
      runWritePipeline: async (input: { repoKey: string; issueNumber: number; resumeRunId?: string }) => {
        calls.push(input);
        return { result: "pr-open", runId: "run-9" };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 9 });
    expect(calls).toEqual([expect.objectContaining({ repoKey: "idea-foundry", issueNumber: 9, resumeRunId: "run-9" })]);
  });

  it("routes a committed claim through post-commit publish without rerunning implementation or commit", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("processing-committed-claim");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "processing", lastResult: "pipeline-error", lastReasonCode: "remote-publish-disabled" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);
    const calls: Array<{ repoKey: string; issueNumber: number; resumeRunId?: string }> = [];

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:implementing" }] }),
      writeClaimExists: () => true,
      readWriteClaim: () => ({
        state: "committed",
        reasonCode: "issue-committed",
        executionStage: "implementation-completed",
        runId: "run-9",
        repositoryOwner: "kyamada1928",
        repositoryName: "idea-foundry",
        issueNumber: 9,
        branchName: "agent/issue-9-implementation",
        commitSha: "a".repeat(40),
      }),
      evaluateInterruptedAttempt: () => {
        throw new Error("pre-implementation resume should not be used");
      },
      runWritePipeline: async (input: { repoKey: string; issueNumber: number; resumeRunId?: string }) => {
        calls.push(input);
        return { result: "pr-open", runId: "run-9", pullRequestNumber: 9 };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 9 });
    expect(calls).toEqual([expect.objectContaining({ repoKey: "idea-foundry", issueNumber: 9, resumeRunId: "run-9" })]);
  });

  it("rejects a pending dispatch with an existing claim when the previous reason is not an allowed transient interruption", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("pending-claim-unknown");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "pending", lastResult: "pipeline-error", lastReasonCode: "unknown-error" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);

    await expect(
      consumeOneDispatchRequest({
        stateRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => idea,
        getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:implementing" }] }),
        writeClaimExists: () => true,
        evaluateInterruptedAttempt: () => ({ resumable: true, runId: "run-9" }),
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "pending-claim-reason-not-resumable" });
  });

  it("keeps claim-owned dispatches processing after transient pipeline errors", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("processing-claim-error");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "processing", processingStartedAt: "2026-07-30T16:04:17.700Z" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);

    await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:implementing" }] }),
      writeClaimExists: () => true,
      evaluateInterruptedAttempt: () => ({ resumable: true, runId: "run-9" }),
      runWritePipeline: async () => ({ result: "blocked", reasonCode: "global-execution-lock-conflict" }),
    });

    const updated = JSON.parse(await fs.readFile(file, "utf8"));
    expect(updated).toMatchObject({
      state: "processing",
      lastResult: "blocked",
      lastReasonCode: "global-execution-lock-conflict",
    });
  });

  it("does not return a dispatch to generic pending when the pipeline creates a claim before a transient error", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("post-claim-error");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);
    let claimExists = false;

    await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: claimExists ? "agent:implementing" : "agent:write-approved" }] }),
      writeClaimExists: () => claimExists,
      runWritePipeline: async () => {
        claimExists = true;
        return { result: "blocked", reasonCode: "global-execution-lock-conflict" };
      },
    });

    const updated = JSON.parse(await fs.readFile(file, "utf8"));
    expect(updated).toMatchObject({
      state: "processing",
      lastResult: "blocked",
      lastReasonCode: "global-execution-lock-conflict",
    });
  });

  it("does not resume a processing dispatch when the interrupted attempt is unsafe or active", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("processing-claim-unsafe");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    const file = await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 9);
    const original = JSON.parse(await fs.readFile(file, "utf8"));
    await writeJson(file, { ...original, state: "processing", processingStartedAt: "2026-07-30T16:04:17.700Z" });
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 9);

    await expect(
      consumeOneDispatchRequest({
        stateRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => idea,
        getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:implementing" }] }),
        writeClaimExists: () => true,
        evaluateInterruptedAttempt: () => ({ resumable: false, reasonCode: "active-execution" }),
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "active-execution" });
  });

  it("is idempotent when the same request is seen again", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("idempotent");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    let calls = 0;
    const options = {
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
      writeClaimExists: () => false,
      runWritePipeline: async () => {
        calls += 1;
        return { result: "pr-open" };
      },
    };

    expect(await consumeOneDispatchRequest(options)).toMatchObject({ result: "consumed" });
    expect(await consumeOneDispatchRequest(options)).toMatchObject({ result: "no-pending-dispatch" });
    expect(calls).toBe(1);
  });

  it("ignores stale terminal dispatch evidence while consuming the current approved Issue", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("stale-terminal");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });
    const stateRoot = path.join(base, "state");
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 4, "old-a");
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 4, "old-b");
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 4);
    await writeDispatch(stateRoot, "kyamada1928", "idea-foundry", 7, "current");
    await writeAction(stateRoot, "kyamada1928", "idea-foundry", 7);
    const calls: Array<{ repoKey: string; issueNumber: number }> = [];

    const result = await consumeOneDispatchRequest({
      stateRoot,
      registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
      env: {},
      resolveRepoFromMap: () => idea,
      getIssue: ({ issueNumber }: { issueNumber: number }) =>
        issueNumber === 4
          ? { state: "OPEN", labels: [{ name: "agent:done" }] }
          : { state: "OPEN", labels: [{ name: "agent:write-approved" }] },
      writeClaimExists: () => false,
      runWritePipeline: async (input: { repoKey: string; issueNumber: number }) => {
        calls.push(input);
        return { result: "pr-open", runId: "run-7" };
      },
    });

    expect(result).toMatchObject({ result: "consumed", repoKey: "idea-foundry", issueNumber: 7 });
    expect(calls).toEqual([expect.objectContaining({ repoKey: "idea-foundry", issueNumber: 7 })]);
  });

  it("fails closed for blocked repos, missing approval, wrong lifecycle, duplicate pending request, or existing claim", async () => {
    const { consumeOneDispatchRequest } = await importConsumer();
    const base = await makeTempDir("closed");
    const idea = path.join(base, "idea-foundry");
    await fs.mkdir(idea, { recursive: true });

    const blockedRoot = path.join(base, "blocked-state");
    await writeDispatch(blockedRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(blockedRoot, "kyamada1928", "idea-foundry", 7);
    await expect(
      consumeOneDispatchRequest({
        stateRoot: blockedRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "BLOCKED")]),
        env: {},
        resolveRepoFromMap: () => idea,
        getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
        writeClaimExists: () => false,
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "repository-not-active" });

    const wrongLifecycleRoot = path.join(base, "wrong-lifecycle");
    await writeDispatch(wrongLifecycleRoot, "kyamada1928", "idea-foundry", 7);
    await writeAction(wrongLifecycleRoot, "kyamada1928", "idea-foundry", 7);
    await expect(
      consumeOneDispatchRequest({
        stateRoot: wrongLifecycleRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => idea,
        getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:analyzed" }] }),
        writeClaimExists: () => false,
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "issue-not-write-approved" });

    const duplicateRoot = path.join(base, "duplicate");
    await writeDispatch(duplicateRoot, "kyamada1928", "idea-foundry", 7, "a");
    await writeDispatch(duplicateRoot, "kyamada1928", "idea-foundry", 7, "b");
    await writeAction(duplicateRoot, "kyamada1928", "idea-foundry", 7);
    await expect(
      consumeOneDispatchRequest({
        stateRoot: duplicateRoot,
        registry: registry([repo("idea-foundry", "kyamada1928/idea-foundry", idea, "ACTIVE")]),
        env: {},
        resolveRepoFromMap: () => idea,
        getIssue: () => ({ state: "OPEN", labels: [{ name: "agent:write-approved" }] }),
        writeClaimExists: () => false,
        runWritePipeline: async () => ({ result: "pr-open" }),
      }),
    ).resolves.toMatchObject({ result: "blocked", reasonCode: "ambiguous-dispatch-request" });
  });
});
