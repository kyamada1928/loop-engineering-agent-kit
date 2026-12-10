import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scannerScript = path.join(root, "scripts", "issue-scanner.mjs");
const tempDirs: string[] = [];
const itUnix = process.platform === "win32" ? it.skip : it;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-issue-scanner-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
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

function runScanner(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [scannerScript, ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    env: { ...process.env, NODE_ENV: "test", ...env },
  });
}

describe("issue scanner CLI", () => {
  it("rejects missing repo-key, unknown options, duplicates, positionals, and invalid keys", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { parseScannerArgs } = await import("../scripts/issue-scanner/cli.mjs");

    expect(() => parseScannerArgs([])).toThrow("Missing required option: --repo-key");
    expect(() => parseScannerArgs(["--repo-key"])).toThrow("Missing value");
    expect(() => parseScannerArgs(["--repo-key", "bookshelf", "--model", "x"])).toThrow("Unsupported option");
    expect(() => parseScannerArgs(["--repo-key", "bookshelf", "--repo-key", "bookshelf"])).toThrow("Duplicate option");
    expect(() => parseScannerArgs(["--dry-run", "--dry-run", "--repo-key", "bookshelf"])).toThrow("Duplicate option");
    expect(() => parseScannerArgs(["bookshelf"])).toThrow("Unexpected positional argument");
    expect(() => parseScannerArgs(["--repo-key", "BookShelf"])).toThrow("Invalid repository key");
    expect(() => parseScannerArgs(["--repo-key", "book/shelf"])).toThrow("Invalid repository key");
    expect(() => parseScannerArgs(["--repo-key", "book;shelf"])).toThrow("Invalid repository key");
    expect(() => parseScannerArgs(["--repo-key", "../escape"])).toThrow("Invalid repository key");
    expect(parseScannerArgs(["--repo-key", "bookshelf"])).toEqual({ repoKey: "bookshelf", dryRun: false });
    expect(parseScannerArgs(["--repo-key", "bookshelf", "--dry-run"])).toEqual({
      repoKey: "bookshelf",
      dryRun: true,
    });
  });

  it("returns usage exit code for invalid CLI via process entry", () => {
    const result = runScanner(["--repo-key", "bad;key"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Invalid repository key|Invalid/);
    expect(result.stdout).toBe("");
  });
});

describe("issue scanner selection", () => {
  it("selects the lowest eligible agent:ready OPEN issue and excludes invalid states", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { selectEligibleIssue } = await import("../scripts/issue-scanner/select.mjs");

    const items = [
      { number: 30, state: "open", labels: [{ name: "agent:ready" }], title: "later", body: "secret body" },
      { number: 8, state: "open", labels: [{ name: "agent:ready" }], title: "earlier", body: "do not leak" },
      { number: 3, state: "open", labels: [], title: "no ready" },
      { number: 4, state: "closed", labels: [{ name: "agent:ready" }] },
      { number: 5, state: "open", labels: [{ name: "agent:running" }] },
      { number: 6, state: "open", labels: [{ name: "agent:analyzed" }] },
      { number: 7, state: "open", labels: [{ name: "agent:blocked" }] },
      { number: 9, state: "open", labels: [{ name: "agent:failed" }] },
      {
        number: 10,
        state: "open",
        labels: [{ name: "agent:ready" }, { name: "agent:running" }],
      },
      {
        number: 2,
        state: "open",
        labels: [{ name: "agent:ready" }],
        pull_request: { url: "https://api.github.com/repos/o/r/pulls/2" },
      },
      { number: 1, state: "open", labels: [{ name: "bug" }] },
    ];

    // Return order is reverse of number order to prove sorting is local.
    const shuffled = [...items].reverse();
    expect(selectEligibleIssue(shuffled)).toEqual({
      candidateFound: true,
      candidateIssueNumber: 8,
      eligibilityResult: "eligible",
      reasonCode: "eligible-issue-found",
    });
  });

  it("returns not-found when no eligible issue exists", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { selectEligibleIssue } = await import("../scripts/issue-scanner/select.mjs");
    expect(selectEligibleIssue([{ number: 1, state: "open", labels: [{ name: "bug" }] }])).toEqual({
      candidateFound: false,
      candidateIssueNumber: null,
      eligibilityResult: "not-found",
      reasonCode: "no-eligible-issue",
    });
  });

  it("fails closed on unexpected schema", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { selectEligibleIssue } = await import("../scripts/issue-scanner/select.mjs");
    expect(() => selectEligibleIssue("nope" as unknown as unknown[])).toThrow("Issue list must be an array");
    expect(() => selectEligibleIssue([{ number: "8", state: "open", labels: [] }])).toThrow(
      "Issue number must be a positive integer",
    );
    expect(() => selectEligibleIssue([{ number: 1, state: "open", labels: "ready" }])).toThrow(
      "Issue labels must be an array",
    );
  });
});

describe("issue scanner end-to-end with injected gh/git", () => {
  it("emits safe JSON for eligible and not-found cases without leaking secrets", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/issue-scanner/run.mjs");
    const base = await makeTempDir("e2e");
    const repo = await makeRepo(base);
    const stateRoot = path.join(base, "state");
    const map = path.join(base, "repos.json");
    await writeJson(map, { schemaVersion: 1, repositories: { bookshelf: repo } });

    const calls: Array<{ command: string; args: string[]; input?: string }> = [];
    let issueLabels = ["agent:ready"];
    const agentLabels = ["agent:ready", "agent:running", "agent:analyzed", "agent:blocked", "agent:failed"];

    const execText = (command: string, args: string[], options: { input?: string } = {}) => {
      const entry: { command: string; args: string[]; input?: string } = { command, args };
      if (options.input !== undefined) entry.input = options.input;
      calls.push(entry);
      if (command === "git" && args[0] === "remote") return "https://github.com/kyamada1928/BookShelf.git";
      if (command === "gh" && args[0] === "api" && args[1] === "user") return "kyamada1928";
      if (command === "gh" && args[0] === "repo" && args[1] === "view") {
        return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "ADMIN" });
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("/labels")) {
        return JSON.stringify(agentLabels.map((name) => ({ name })));
      }
      if (command === "gh" && args[0] === "api" && String(args[1]).includes("issues?state=open")) {
        return JSON.stringify([
          {
            number: 12,
            state: "open",
            labels: [{ name: "agent:ready" }],
            title: "should not appear",
            body: "PROMPT INJECTION; rm -rf /",
          },
          {
            number: 99,
            state: "open",
            labels: [{ name: "agent:ready" }],
            title: "later",
            body: "token=ghp_secret",
          },
        ]);
      }
      if (command === "gh" && args[0] === "api" && args[1] === "--method" && args[2] === "PATCH") {
        issueLabels = (JSON.parse(options.input ?? "{}") as { labels: string[] }).labels;
        return "{}";
      }
      if (command === "gh" && args[0] === "api" && /issues\/12$/.test(String(args[1]))) {
        return JSON.stringify({
          number: 12,
          state: "open",
          labels: issueLabels.map((name) => ({ name })),
          title: "should not appear",
          body: "PROMPT INJECTION; rm -rf /",
        });
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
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
      invokeBridge: () => ({
        exitCode: 0,
        args: ["--repo-key", "bookshelf", "--issue", "12"],
        bridgePath: path.join(root, "bin", "agent-kit-openclaw-run"),
        result: {
          schemaVersion: 1,
          timestamp: "2026-07-27T00:00:00.000Z",
          repoKey: "bookshelf",
          issueNumber: 12,
          dryRun: false,
          runnerExitCode: 0,
          result: "runner-exited-zero",
          cleanupResult: "removed",
          worktreePreserved: false,
          reasonCode: null,
        },
      }),
      now: () => new Date("2026-07-27T00:00:00.000Z"),
      runId: "run-claim-1",
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    });

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const payload = JSON.parse(stdout[0] ?? "{}");
    expect(payload).toEqual({
      schemaVersion: 1,
      timestamp: "2026-07-27T00:00:00.000Z",
      repoKey: "bookshelf",
      candidateFound: true,
      candidateIssueNumber: 12,
      eligibilityResult: "eligible",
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
    expect(serialized).not.toContain("should not appear");
    expect(serialized).not.toContain("PROMPT INJECTION");
    expect(serialized).not.toContain("ghp_secret");
    expect(serialized).not.toContain(repo);
    expect(serialized).not.toContain(stateRoot);
    expect(serialized).not.toContain("AGENT_KIT");

    const claimFile = path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-12", "claim.json");
    const claim = JSON.parse(await fs.readFile(claimFile, "utf8")) as { issueNumber: number; state: string };
    expect(claim.issueNumber).toBe(12);
    expect(claim.state).toBe("analyzed");
    await expect(fs.stat(path.join(stateRoot, "locks", "scanner.lock"))).rejects.toThrow();

    expect(calls.some((call) => call.command === "gh" && call.args.includes("api") && call.args.includes("user"))).toBe(
      true,
    );
    expect(
      calls.some(
        (call) =>
          call.command === "gh" &&
          call.args[0] === "api" &&
          call.args[1] === "repos/kyamada1928/BookShelf/issues?state=open&per_page=100" &&
          call.args.includes("--paginate"),
      ),
    ).toBe(true);
    expect(calls.every((call) => Array.isArray(call.args))).toBe(true);
    expect(calls.some((call) => call.args.includes("issue") && call.args.includes("comment"))).toBe(false);
    expect(calls.some((call) => call.args.includes("--method") && call.args.includes("PATCH"))).toBe(true);
    expect(issueLabels).toEqual(["agent:analyzed"]);

    const noneOut: string[] = [];
    const noneCode = main(["--repo-key", "bookshelf", "--dry-run"], {
      env: {
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
        AGENT_KIT_ALLOWED_REPOS: repo,
        NODE_ENV: "test",
      },
      execText: (command: string, args: string[]) => {
        if (command === "git" && args[0] === "remote") return "git@github.com:kyamada1928/BookShelf.git";
        if (command === "gh" && args[0] === "api" && args[1] === "user") return "kyamada1928";
        if (command === "gh" && args[0] === "repo" && args[1] === "view") {
          return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "READ" });
        }
        if (command === "gh" && args[0] === "api" && String(args[1]).startsWith("repos/")) {
          return JSON.stringify([{ number: 1, state: "open", labels: [{ name: "bug" }] }]);
        }
        throw new Error(`unexpected command: ${command}`);
      },
      now: () => new Date("2026-07-27T01:00:00.000Z"),
      stdout: (line: string) => noneOut.push(line),
      stderr: () => undefined,
    });
    expect(noneCode).toBe(0);
    expect(JSON.parse(noneOut[0] ?? "{}")).toEqual({
      schemaVersion: 1,
      timestamp: "2026-07-27T01:00:00.000Z",
      repoKey: "bookshelf",
      candidateFound: false,
      candidateIssueNumber: null,
      eligibilityResult: "not-found",
      reasonCode: "no-eligible-issue",
      dryRun: true,
      dispatchLockAcquired: false,
      claimCreated: false,
      issueStateTransition: "none",
      bridgeInvoked: false,
      bridgeExitCode: null,
      claimState: null,
    });
  });

  it("maps config and preflight failures to exit codes without writing state", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/issue-scanner/run.mjs");
    const base = await makeTempDir("errors");
    const repo = await makeRepo(base);
    const map = path.join(base, "repos.json");
    await writeJson(map, { schemaVersion: 1, repositories: { bookshelf: repo } });

    const stderr: string[] = [];
    expect(
      main(["--repo-key", "bookshelf", "--dry-run"], {
        env: { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map, NODE_ENV: "test" },
        stderr: (line: string) => stderr.push(line),
      }),
    ).toBe(3);

    expect(
      main(["--repo-key", "bookshelf", "--dry-run"], {
        env: {
          AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
          AGENT_KIT_ALLOWED_REPOS: repo,
          NODE_ENV: "test",
        },
        execText: () => {
          throw new Error("origin remote is required");
        },
        stderr: () => undefined,
      }),
    ).toBe(4);

    expect(
      main(["--repo-key", "bookshelf", "--dry-run"], {
        env: {
          AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
          AGENT_KIT_ALLOWED_REPOS: repo,
          NODE_ENV: "test",
        },
        execText: (command: string, args: string[]) => {
          if (command === "git") return "https://github.com/kyamada1928/BookShelf.git";
          if (args[0] === "api" && args[1] === "user") return "user";
          if (args[0] === "repo") {
            return JSON.stringify({ nameWithOwner: "kyamada1928/BookShelf", viewerPermission: "ADMIN" });
          }
          throw new Error("boom");
        },
        stderr: () => undefined,
      }),
    ).toBe(5);

    const leftover = await fs.readdir(base);
    expect(leftover.every((name) => name === "repo" || name === "repos.json")).toBe(true);
  });

  it("rejects relative, symlink, malformed, unknown-field maps and unknown keys", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { resolveRepoFromMap } = await import("../scripts/openclaw/repo-map.mjs");
    const base = await makeTempDir("map");
    const repo = await makeRepo(base);
    const target = path.join(base, "target.json");
    const link = path.join(base, "link.json");
    await writeJson(target, { schemaVersion: 1, repositories: { bookshelf: repo } });
    await fs.symlink(target, link);

    expect(() => resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: "relative.json" })).toThrow(
      "must be absolute",
    );
    expect(() =>
      resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: link, AGENT_KIT_ALLOWED_REPOS: repo }),
    ).toThrow("must not be a symlink");
    await fs.writeFile(target, "{");
    expect(() =>
      resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: target, AGENT_KIT_ALLOWED_REPOS: repo }),
    ).toThrow("invalid JSON");
    await writeJson(target, { schemaVersion: 1, repositories: { bookshelf: repo }, extra: true });
    expect(() =>
      resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: target, AGENT_KIT_ALLOWED_REPOS: repo }),
    ).toThrow("Unknown repo map field");
    await writeJson(target, { schemaVersion: 1, repositories: { bookshelf: repo } });
    expect(() =>
      resolveRepoFromMap("missing", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: target, AGENT_KIT_ALLOWED_REPOS: repo }),
    ).toThrow("Repository key is not configured");
    const other = await makeRepo(base, "other");
    expect(() =>
      resolveRepoFromMap("bookshelf", { AGENT_KIT_OPENCLAW_REPO_MAP_FILE: target, AGENT_KIT_ALLOWED_REPOS: other }),
    ).toThrow("not allowlisted");
  });
});

describe("issue scanner process safety", () => {
  itUnix("does not allow NODE_ENV production to honor test gh binary override", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { resolveGhBinary } = await import("../scripts/issue-scanner/github.mjs");
    expect(resolveGhBinary({ NODE_ENV: "production", AGENT_KIT_GH_BIN_FOR_TEST: "/tmp/fake-gh" })).toBe("gh");
    expect(resolveGhBinary({ NODE_ENV: "test", AGENT_KIT_GH_BIN_FOR_TEST: "/tmp/fake-gh" })).toBe("/tmp/fake-gh");
  });

  it("uses shell:false for default exec helper", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { defaultExecText } = await import("../scripts/issue-scanner/github.mjs");
    expect(() => defaultExecText(process.execPath, ["-e", "process.exit(0)"])).not.toThrow();
  });
});
