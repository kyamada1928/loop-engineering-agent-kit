import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-m10d-${prefix}-`));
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

const AGENT_LABELS = ["agent:ready", "agent:running", "agent:analyzed", "agent:blocked", "agent:failed"];

function labelListPayload() {
  return JSON.stringify(AGENT_LABELS.map((name) => ({ name })));
}

describe("M-10d labels helpers", () => {
  it("preserves non-agent labels and replaces only the agent state label", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { buildLabelsWithAgentState, revalidateClaimedIssue, inspectIssueAfterBridge } = await import("../scripts/issue-scanner/labels.mjs");
    expect(buildLabelsWithAgentState(["bug", "agent:ready", "priority"], "agent:running")).toEqual([
      "bug",
      "priority",
      "agent:running",
    ]);
    expect(
      revalidateClaimedIssue({
        issue: { number: 12, state: "OPEN", labels: ["agent:ready"], isPullRequest: false },
        expectedIssueNumber: 12,
        githubRepo: "kyamada1928/BookShelf",
      }).ok,
    ).toBe(true);
    expect(
      revalidateClaimedIssue({
        issue: { number: 12, state: "CLOSED", labels: ["agent:ready"], isPullRequest: false },
        expectedIssueNumber: 12,
        githubRepo: "kyamada1928/BookShelf",
      }).reasonCode,
    ).toBe("issue-closed-before-run");
    expect(
      inspectIssueAfterBridge(
        { number: 12, state: "OPEN", labels: ["bug", "agent:analyzed"], isPullRequest: false },
        12,
      ).reasonCode,
    ).toBe("issue-state-changed-during-run");
  });
});

describe("M-10d claim transitions", () => {
  it("allows claimed→running→analyzed and rejects illegal transitions / runId mismatch", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { createIssueClaim, updateIssueClaim, readClaimMetadata } = await import("../scripts/issue-scanner/claim.mjs");
    const base = await makeTempDir("claim-lifecycle");
    const stateRoot = path.join(base, "state");
    await fs.mkdir(stateRoot);
    const created = createIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 12,
      runId: "run-1",
      now: new Date("2026-07-27T00:00:00.000Z"),
    });
    expect(created.metadata.state).toBe("claimed");
    const running = updateIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 12,
      expectedRunId: "run-1",
      toState: "running",
      now: new Date("2026-07-27T00:01:00.000Z"),
      patch: { startedAt: "2026-07-27T00:01:00.000Z" },
    });
    expect(running.metadata.state).toBe("running");
    const analyzed = updateIssueClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 12,
      expectedRunId: "run-1",
      toState: "analyzed",
      now: new Date("2026-07-27T00:02:00.000Z"),
      patch: {
        finishedAt: "2026-07-27T00:02:00.000Z",
        result: "analyzed",
        reasonCode: "issue-analyzed",
        runnerExitCode: 0,
        cleanupResult: "removed",
      },
    });
    expect(analyzed.metadata.state).toBe("analyzed");
    expect(readClaimMetadata(created.path).state).toBe("analyzed");
    expect(() =>
      updateIssueClaim({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        issueNumber: 12,
        expectedRunId: "run-1",
        toState: "running",
      }),
    ).toThrow("not allowed");
    expect(() =>
      updateIssueClaim({
        stateRoot,
        githubRepo: "kyamada1928/BookShelf",
        issueNumber: 12,
        expectedRunId: "other",
        toState: "failed",
      }),
    ).toThrow("runId mismatch");
  });
});

describe("M-10d bridge output validation", () => {
  it("accepts the last valid bridge JSON and rejects identity / schema problems", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { extractBridgeResult, assertBridgeIdentity } = await import("../scripts/issue-scanner/bridge.mjs");
    const noisy = [
      "codex chatter",
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-07-27T00:00:00.000Z",
        repoKey: "bookshelf",
        issueNumber: 12,
        dryRun: false,
        runnerExitCode: 1,
        result: "runner-exited-nonzero",
        cleanupResult: null,
        worktreePreserved: false,
        reasonCode: null,
      }),
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-07-27T00:00:01.000Z",
        repoKey: "bookshelf",
        issueNumber: 12,
        dryRun: false,
        runnerExitCode: 0,
        result: "runner-exited-zero",
        cleanupResult: "removed",
        worktreePreserved: false,
        reasonCode: null,
      }),
    ].join("\n");
    const parsed = extractBridgeResult(noisy);
    expect(parsed.runnerExitCode).toBe(0);
    expect(() =>
      assertBridgeIdentity(parsed, {
        expectedRepoKey: "other",
        expectedIssueNumber: 12,
        repoKey: "bookshelf",
        issueNumber: 12,
      }),
    ).toThrow("repoKey mismatch");
    expect(() => extractBridgeResult('{"schemaVersion":2,"oops":true}')).toThrow("not found");
  });
});

describe("M-10d classify", () => {
  it("maps success, lock conflict, cleanup preserve, and unknown failures", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { classifyBridgeOutcome } = await import("../scripts/issue-scanner/classify.mjs");
    expect(
      classifyBridgeOutcome({
        bridgeExitCode: 0,
        bridgeResult: {
          result: "runner-exited-zero",
          runnerExitCode: 0,
          cleanupResult: "removed",
          worktreePreserved: false,
        },
      }).outcome,
    ).toBe("analyzed");
    expect(
      classifyBridgeOutcome({
        bridgeExitCode: 69,
        bridgeResult: {
          result: "runner-exited-nonzero",
          runnerExitCode: 69,
          reasonCode: "global-execution-lock-conflict",
        },
      }).outcome,
    ).toBe("blocked");
    expect(
      classifyBridgeOutcome({
        bridgeExitCode: 0,
        bridgeResult: {
          result: "runner-exited-zero",
          runnerExitCode: 0,
          worktreePreserved: true,
          cleanupResult: "preserved-dirty",
        },
      }).reasonCode,
    ).toBe("cleanup-preserved-for-safety");
    expect(
      classifyBridgeOutcome({
        bridgeExitCode: 1,
        bridgeResult: { result: "runner-exited-nonzero", runnerExitCode: 1 },
      }).outcome,
    ).toBe("failed");
  });
});

describe("M-10d scanner integration", () => {
  it("happy path: claim, ready→running, bridge once, running→analyzed, releases lock", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/issue-scanner/run.mjs");
    const base = await makeTempDir("happy");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));

    /** @type {Array<{ command: string, args: string[], input?: string }>} */
    const calls: Array<{ command: string; args: string[]; input?: string }> = [];
    let issueLabels = ["bug", "agent:ready"];
    const issueState = "open";

    const execText = (command: string, args: string[], options: { input?: string } = {}) => {
      const entry: { command: string; args: string[]; input?: string } = { command, args };
      if (options.input !== undefined) entry.input = options.input;
      calls.push(entry);
      if (command === "git" && args[0] === "remote") return "https://github.com/kyamada1928/BookShelf.git";
      if (command === "gh" && args[0] === "api" && args[1] === "user") return "user";
      if (command === "gh" && args[0] === "repo") {
        return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "WRITE" });
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("/labels")) {
        return labelListPayload();
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("issues?state=open")) {
        return JSON.stringify([
          {
            number: 12,
            state: "open",
            labels: [{ name: "bug" }, { name: "agent:ready" }],
            title: "secret-title",
            body: "secret-body",
          },
        ]);
      }
      if (command === "gh" && args[0] === "api" && args[1] === "--method" && args[2] === "PATCH") {
        const body = JSON.parse(options.input ?? "{}") as { labels: string[] };
        issueLabels = body.labels;
        return JSON.stringify({ number: 12, state: issueState, labels: issueLabels.map((name) => ({ name })) });
      }
      if (command === "gh" && args[0] === "api" && /^repos\/.+\/issues\/12$/.test(String(args[1]))) {
        return JSON.stringify({
          number: 12,
          state: issueState,
          labels: issueLabels.map((name) => ({ name })),
          title: "secret-title",
          body: "secret-body",
        });
      }
      throw new Error(`unexpected ${command} ${args.join(" ")}`);
    };

    const bridgeCalls: Array<{ repoKey: string; issueNumber: number }> = [];
    const invokeBridge = (opts: { repoKey: string; issueNumber: number }) => {
      bridgeCalls.push({ repoKey: opts.repoKey, issueNumber: opts.issueNumber });
      expect(Object.keys(opts).sort()).toEqual(["env", "issueNumber", "kitRoot", "repoKey"].sort());
      return {
        exitCode: 0,
        args: ["bridge", "--repo-key", opts.repoKey, "--issue", String(opts.issueNumber)],
        bridgePath: path.join(kitRoot, "bin", "agent-kit-openclaw-run"),
        result: {
          schemaVersion: 1,
          timestamp: "2026-07-27T00:00:00.000Z",
          repoKey: opts.repoKey,
          issueNumber: opts.issueNumber,
          dryRun: false,
          runnerExitCode: 0,
          result: "runner-exited-zero",
          cleanupResult: "removed",
          worktreePreserved: false,
          reasonCode: null,
        },
      };
    };

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = main(["--repo-key", "bookshelf"], {
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
        AGENT_KIT_ALLOWED_REPOS: repo,
        AGENT_KIT_STATE_ROOT: stateRoot,
        NODE_ENV: "test",
      },
      execText,
      invokeBridge,
      now: () => new Date("2026-07-27T05:00:00.000Z"),
      runId: "run-happy",
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    });

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const payload = JSON.parse(stdout[0] ?? "{}");
    expect(payload).toMatchObject({
      candidateFound: true,
      candidateIssueNumber: 12,
      reasonCode: "issue-analyzed",
      dryRun: false,
      dispatchLockAcquired: true,
      claimCreated: true,
      issueStateTransition: "ready-to-running-to-analyzed",
      bridgeInvoked: true,
      bridgeExitCode: 0,
      claimState: "analyzed",
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("secret-title");
    expect(serialized).not.toContain("secret-body");
    expect(serialized).not.toContain(repo);
    expect(serialized).not.toContain(stateRoot);

    expect(bridgeCalls).toEqual([{ repoKey: "bookshelf", issueNumber: 12 }]);
    expect(issueLabels).toEqual(["bug", "agent:analyzed"]);
    const patchBodies = calls.filter((call) => call.args.includes("PATCH")).map((call) => JSON.parse(call.input ?? "{}"));
    expect(patchBodies).toHaveLength(2);
    expect(patchBodies[0].labels).toEqual(["bug", "agent:running"]);
    expect(patchBodies[1].labels).toEqual(["bug", "agent:analyzed"]);

    const claim = JSON.parse(
      await fs.readFile(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-12", "claim.json"), "utf8"),
    ) as { state: string; reasonCode: string };
    expect(claim.state).toBe("analyzed");
    expect(claim.reasonCode).toBe("issue-analyzed");
    await expect(fs.stat(path.join(stateRoot, "locks", "scanner.lock"))).rejects.toThrow();
  });

  it("stops without claim when agent labels are incomplete", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/issue-scanner/run.mjs");
    const base = await makeTempDir("labels-missing");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    let bridgeInvoked = false;
    const code = main(["--repo-key", "bookshelf"], {
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
        AGENT_KIT_ALLOWED_REPOS: repo,
        AGENT_KIT_STATE_ROOT: stateRoot,
        NODE_ENV: "test",
      },
      execText: (command: string, args: string[]) => {
        if (command === "git") return "https://github.com/kyamada1928/BookShelf.git";
        if (args[0] === "api" && args[1] === "user") return "user";
        if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "WRITE" });
        if (String(args[1]).includes("/labels")) return JSON.stringify([{ name: "agent:ready" }]);
        if (String(args[1]).includes("issues?state=open")) {
          return JSON.stringify([{ number: 3, state: "open", labels: [{ name: "agent:ready" }] }]);
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
      invokeBridge: () => {
        bridgeInvoked = true;
        throw new Error("should not invoke");
      },
      runId: "run-labels",
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(code).toBe(8);
    expect(bridgeInvoked).toBe(false);
    await expect(fs.stat(path.join(stateRoot, "claims"))).rejects.toThrow();
  });

  it("maps lock conflict bridge result to blocked and does not stream bridge output", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/issue-scanner/run.mjs");
    const base = await makeTempDir("blocked");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    let issueLabels = ["agent:ready"];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = main(["--repo-key", "bookshelf"], {
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
        AGENT_KIT_ALLOWED_REPOS: repo,
        AGENT_KIT_STATE_ROOT: stateRoot,
        NODE_ENV: "test",
      },
      execText: (command: string, args: string[], options: { input?: string } = {}) => {
        if (command === "git") return "https://github.com/kyamada1928/BookShelf.git";
        if (args[0] === "api" && args[1] === "user") return "user";
        if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "WRITE" });
        if (String(args[1]).includes("/labels")) return labelListPayload();
        if (String(args[1]).includes("issues?state=open")) {
          return JSON.stringify([{ number: 9, state: "open", labels: [{ name: "agent:ready" }] }]);
        }
        if (args[1] === "--method" && args[2] === "PATCH") {
          issueLabels = (JSON.parse(options.input ?? "{}") as { labels: string[] }).labels;
          return "{}";
        }
        if (/issues\/9$/.test(String(args[1]))) {
          return JSON.stringify({ number: 9, state: "open", labels: issueLabels.map((name) => ({ name })) });
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
      invokeBridge: () => ({
        exitCode: 69,
        args: [],
        bridgePath: "x",
        result: {
          schemaVersion: 1,
          timestamp: "2026-07-27T00:00:00.000Z",
          repoKey: "bookshelf",
          issueNumber: 9,
          dryRun: false,
          runnerExitCode: 69,
          result: "runner-exited-nonzero",
          cleanupResult: null,
          worktreePreserved: false,
          reasonCode: "global-execution-lock-conflict",
        },
      }),
      now: () => new Date("2026-07-27T06:00:00.000Z"),
      runId: "run-blocked",
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    });
    expect(code).toBe(11);
    expect(stderr).toEqual([]);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0] ?? "{}")).toMatchObject({
      claimState: "blocked",
      reasonCode: "global-execution-lock-conflict",
      bridgeInvoked: true,
    });
    expect(issueLabels).toEqual(["agent:blocked"]);
  });

  it("dry-run still writes nothing and does not invoke bridge", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/issue-scanner/run.mjs");
    const base = await makeTempDir("dry");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await fs.writeFile(map, JSON.stringify({ schemaVersion: 1, repositories: { bookshelf: repo } }));
    let bridgeInvoked = false;
    const stdout: string[] = [];
    const code = main(["--repo-key", "bookshelf", "--dry-run"], {
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
        AGENT_KIT_ALLOWED_REPOS: repo,
        AGENT_KIT_STATE_ROOT: stateRoot,
        NODE_ENV: "test",
      },
      execText: (command: string, args: string[]) => {
        if (command === "git") return "https://github.com/kyamada1928/BookShelf.git";
        if (args[0] === "api" && args[1] === "user") return "user";
        if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "READ" });
        if (String(args[1]).includes("issues?state=open")) return JSON.stringify([]);
        throw new Error(`unexpected ${args.join(" ")}`);
      },
      invokeBridge: () => {
        bridgeInvoked = true;
        throw new Error("no");
      },
      stdout: (line: string) => stdout.push(line),
    });
    expect(code).toBe(0);
    expect(bridgeInvoked).toBe(false);
    expect(JSON.parse(stdout[0] ?? "{}")).toMatchObject({
      dryRun: true,
      claimCreated: false,
      bridgeInvoked: false,
      issueStateTransition: "none",
      claimState: null,
    });
    await expect(fs.stat(stateRoot)).rejects.toThrow();
  });
});

const INNER_RUNNER_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

function bridgeResultJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    timestamp: "2026-07-27T00:00:00.000Z",
    repoKey: "loop-engineering-product",
    issueNumber: 148,
    dryRun: false,
    runnerExitCode: 0,
    result: "runner-exited-zero",
    cleanupResult: "removed",
    worktreePreserved: false,
    reasonCode: null,
    ...overrides,
  });
}

async function makeStubKit(base: string, source: string) {
  const kit = path.join(base, "kit");
  await fs.mkdir(path.join(kit, "bin"), { recursive: true });
  await fs.writeFile(path.join(kit, "bin", "agent-kit-openclaw-run"), source, { mode: 0o755 });
  return kit;
}

const STUB_BRIDGE = `import { writeSync } from "node:fs";
const stdoutBytes = Number(process.env.STUB_STDOUT_BYTES ?? "0");
const stderrPrefixBytes = Number(process.env.STUB_STDERR_PREFIX_BYTES ?? "0");
const exitCode = Number(process.env.STUB_EXIT_CODE ?? "0");
const payload = process.env.STUB_BRIDGE_JSON ?? "";
if (stdoutBytes > 0) writeSync(1, Buffer.alloc(stdoutBytes, 0x78));
if (stderrPrefixBytes > 0) writeSync(2, Buffer.alloc(stderrPrefixBytes, 0x79));
if (payload) writeSync(2, Buffer.from(\`\${payload}\\n\`));
process.exit(exitCode);
`;

describe("dedicated analysis bridge output budget", () => {
  it("matches the inner OpenClaw runner 8 MiB capture contract", async () => {
    const inner = await fs.readFile(path.join(kitRoot, "scripts/openclaw-codex-run.mjs"), "utf8");
    expect(inner).toContain("maxBuffer: 8 * 1024 * 1024");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { BRIDGE_OUTPUT_MAX_BYTES } = await import("../scripts/issue-scanner/constants.mjs");
    expect(BRIDGE_OUTPUT_MAX_BYTES).toBe(INNER_RUNNER_OUTPUT_MAX_BYTES);
  });

  it("accepts chatter below the old 256 KiB scanner cap", async () => {
    const base = await makeTempDir("bridge-small");
    const kit = await makeStubKit(base, STUB_BRIDGE);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { invokeDedicatedBridge } = await import("../scripts/issue-scanner/bridge.mjs");
    const outcome = invokeDedicatedBridge({
      repoKey: "loop-engineering-product",
      issueNumber: 148,
      kitRoot: kit,
      env: {
        STUB_STDOUT_BYTES: "1000",
        STUB_BRIDGE_JSON: bridgeResultJson(),
      },
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.result.result).toBe("runner-exited-zero");
  });

  it("accepts chatter above 256 KiB and below the inner runner 8 MiB limit", async () => {
    const base = await makeTempDir("bridge-mid");
    const kit = await makeStubKit(base, STUB_BRIDGE);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { invokeDedicatedBridge } = await import("../scripts/issue-scanner/bridge.mjs");
    const outcome = invokeDedicatedBridge({
      repoKey: "loop-engineering-product",
      issueNumber: 148,
      kitRoot: kit,
      env: {
        STUB_STDOUT_BYTES: String(300_000),
        STUB_BRIDGE_JSON: bridgeResultJson(),
      },
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.result.result).toBe("runner-exited-zero");
  });

  it("fails closed with bridge-output-too-large when the supported limit is exceeded", async () => {
    const base = await makeTempDir("bridge-over");
    const kit = await makeStubKit(base, STUB_BRIDGE);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { invokeDedicatedBridge } = await import("../scripts/issue-scanner/bridge.mjs");
    try {
      invokeDedicatedBridge({
        repoKey: "loop-engineering-product",
        issueNumber: 148,
        kitRoot: kit,
        env: {
          STUB_STDOUT_BYTES: String(INNER_RUNNER_OUTPUT_MAX_BYTES + 1024),
          STUB_BRIDGE_JSON: bridgeResultJson(),
        },
      });
      throw new Error("expected invokeDedicatedBridge to fail closed");
    } catch (error) {
      expect(error).toMatchObject({ reasonCode: "bridge-output-too-large" });
      expect(String(error instanceof Error ? error.message : error)).toMatch(/size|ENOBUFS|maxBuffer/i);
    }
  });

  it("propagates a child nonzero exit after parsing the structured result", async () => {
    const base = await makeTempDir("bridge-nonzero");
    const kit = await makeStubKit(base, STUB_BRIDGE);
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { invokeDedicatedBridge } = await import("../scripts/issue-scanner/bridge.mjs");
    const outcome = invokeDedicatedBridge({
      repoKey: "loop-engineering-product",
      issueNumber: 148,
      kitRoot: kit,
      env: {
        STUB_STDOUT_BYTES: "32",
        STUB_EXIT_CODE: "1",
        STUB_BRIDGE_JSON: bridgeResultJson({
          runnerExitCode: 1,
          result: "runner-exited-nonzero",
        }),
      },
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.result.result).toBe("runner-exited-nonzero");
    expect(outcome.result.runnerExitCode).toBe(1);
  });

  it("does not disable timeout and still classifies spawn failure separately from overflow", async () => {
    const timeouts: Array<number | undefined> = [];
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { invokeDedicatedBridge } = await import("../scripts/issue-scanner/bridge.mjs");
    expect(() =>
      invokeDedicatedBridge({
        repoKey: "loop-engineering-product",
        issueNumber: 148,
        kitRoot,
        spawnSyncImpl: ((
          _command: string,
          _args: string[],
          options: { timeout?: number },
        ) => {
          timeouts.push(options.timeout);
          const error = Object.assign(new Error("spawnSync ENOENT"), { code: "ENOENT" });
          return { status: null, signal: null, error, stdout: "", stderr: "" };
        }) as never,
      }),
    ).toThrow(/Failed to spawn dedicated bridge/);
    expect(timeouts[0]).not.toBe(0);
    try {
      invokeDedicatedBridge({
        repoKey: "loop-engineering-product",
        issueNumber: 148,
        kitRoot,
        spawnSyncImpl: (() => {
          const error = Object.assign(new Error("spawnSync node ENOBUFS"), { code: "ENOBUFS" });
          return { status: null, signal: "SIGTERM", error, stdout: "x", stderr: "" };
        }) as never,
      });
      throw new Error("expected overflow classification");
    } catch (error) {
      expect(error).toMatchObject({ reasonCode: "bridge-output-too-large" });
    }
  });
});
