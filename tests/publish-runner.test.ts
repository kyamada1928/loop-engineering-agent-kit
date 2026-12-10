import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const GITHUB_REPO = "kyamada1928/BookShelf";
const ISSUE_NUMBER = 12;
const BRANCH = "agent/issue-12-implementation";
const COMMIT = "2".repeat(40);
const BASE = "1".repeat(40);

async function temp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-publish-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function harness(options: { claimState?: string; labels?: string[]; env?: Record<string, string> } = {}) {
  const repo = await temp("repo");
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  const state = await temp("state");
  const map = path.join(await temp("map"), "repo-map.json");
  await writeJson(map, { schemaVersion: 1, repositories: { fixture: repo } });
  await writeJson(path.join(state, "claims", "kyamada1928--BookShelf", "issue-12", "claim.json"), {
    schemaVersion: 1,
    runId: "ro",
    pid: 1,
    createdAt: "2026-07-28T00:00:00.000Z",
    state: "analyzed",
    repositoryOwner: "kyamada1928",
    repositoryName: "BookShelf",
    issueNumber: ISSUE_NUMBER,
  });
  await writeJson(path.join(state, "write-claims", "kyamada1928--BookShelf", "issue-12", "claim.json"), {
    schemaVersion: 1,
    runId: "wr",
    pid: 1,
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:10:00.000Z",
    state: options.claimState ?? "committed",
    repositoryOwner: "kyamada1928",
    repositoryName: "BookShelf",
    issueNumber: ISSUE_NUMBER,
    reasonCode: "issue-committed",
    baseCommitSha: BASE,
    codexExitCode: 0,
    changeSetDigest: "a".repeat(64),
    changedFileCount: 2,
    addedLines: 3,
    deletedLines: 1,
    branchName: BRANCH,
    commitSha: COMMIT,
  });
  const calls: { command: string; args: string[]; input?: string }[] = [];
  const labels = options.labels ?? ["agent:implementing", "feature"];
  const env = {
    NODE_ENV: "test",
    AGENT_KIT_OPENCLAW_REPO_MAP_FILE: map,
    AGENT_KIT_ALLOWED_REPOS: repo,
    AGENT_KIT_STATE_ROOT: state,
    AGENT_KIT_LOCK_ROOT_FOR_TEST: await temp("locks"),
    ...options.env,
  };
  const execText = (command: string, args: string[], callOptions?: { input?: string }) => {
    calls.push(callOptions?.input === undefined ? { command, args } : { command, args, input: callOptions.input });
    const joined = args.join(" ");
    if (joined === "remote get-url origin") return `https://github.com/${GITHUB_REPO}`;
    if (joined === "api user --jq .login") return "kyamada1928";
    if (joined.startsWith("repo view")) return JSON.stringify({ nameWithOwner: GITHUB_REPO, viewerPermission: "ADMIN" });
    if (joined === `api repos/${GITHUB_REPO}/issues/${ISSUE_NUMBER}`) {
      return JSON.stringify({ number: ISSUE_NUMBER, state: "open", labels: labels.map((name) => ({ name })) });
    }
    if (joined === `api repos/${GITHUB_REPO} --jq .permissions`) return JSON.stringify({ push: true });
    if (joined === `api repos/${GITHUB_REPO}/labels?per_page=100 --paginate`) {
      return JSON.stringify(["agent:write-approved", "agent:implementing", "agent:pr-open", "agent:blocked", "agent:failed"].map((name) => ({ name })));
    }
    if (joined.includes(`repos/${GITHUB_REPO}/branches/`)) throw new Error("Not Found");
    if (joined.includes(`repos/${GITHUB_REPO}/pulls?state=open`)) return "[]";
    if (args[0] === "pr" && args[1] === "create") return "https://github.com/kyamada1928/BookShelf/pull/99";
    if (args[0] === "api" && args.includes("--method") && args.includes("PATCH") && args.includes(`repos/${GITHUB_REPO}/issues/${ISSUE_NUMBER}`)) return "{}";
    throw new Error(`unexpected ${command} ${joined}`);
  };
  const gitPreflight = () => ({ originUrl: `https://github.com/${GITHUB_REPO}`, currentBranch: "main", defaultBranch: "main", ahead: 0, behind: 0, sourceCommit: BASE });
  const evaluateEligibility = () => {
    const claim = JSON.parse(fsSync.readFileSync(path.join(state, "write-claims", "kyamada1928--BookShelf", "issue-12", "claim.json"), "utf8"));
    return claim.state === "committed"
      ? { ok: true, reasonCode: null, git: { defaultBranch: "main" }, claim, worktreePath: repo }
      : { ok: false, reasonCode: "write-claim-not-committed", git: null, claim, worktreePath: null };
  };
  return { repo, state, env, calls, execText, gitPreflight, evaluateEligibility };
}

afterEach(async () => {
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("publish runner", () => {
  it("accepts only repo-key, issue, and dry-run", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { parsePublishRunnerArgs } = await import("../scripts/publish-runner/cli.mjs");
    expect(parsePublishRunnerArgs(["--repo-key", "bookshelf", "--issue", "12", "--dry-run"])).toEqual({ repoKey: "bookshelf", issueNumber: 12, dryRun: true });
    for (const option of ["--branch", "--remote", "--refspec", "--title", "--body", "--command", "--force"]) {
      expect(() => parsePublishRunnerArgs(["--repo-key", "bookshelf", "--issue", "12", option, "x"])).toThrow(`Unsupported option: ${option}`);
    }
  });

  it("requires kill switch before lock or mutation", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { main } = await import("../scripts/publish-runner/run.mjs");
    const h = await harness();
    const stdout: string[] = [];
    const code = main(["--repo-key", "fixture", "--issue", "12"], { ...h, stdout: (line: string) => stdout.push(line), stderr: () => {}, installSignalHandlers: false, now: () => new Date("2026-07-28T01:00:00.000Z") });
    expect(code).not.toBe(0);
    expect(JSON.parse(stdout[0]!).reasonCode).toBe("remote-publish-disabled");
    expect(h.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
  });

  it("pushes the fixed branch, verifies remote SHA, and creates only a draft PR", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { main } = await import("../scripts/publish-runner/run.mjs");
    const h = await harness({ env: { AGENT_KIT_ENABLE_REMOTE_PUBLISH: "1" } });
    const pushed: string[][] = [];
    const stdout: string[] = [];
    const code = main(["--repo-key", "fixture", "--issue", "12"], {
      ...h,
      stdout: (line: string) => stdout.push(line),
      stderr: () => {},
      installSignalHandlers: false,
      now: () => new Date("2026-07-28T01:00:00.000Z"),
      pushBranch: ({ branchName }: { branchName: string }) => pushed.push(["push", "-u", "origin", branchName]),
      readRemoteSha: () => COMMIT,
      createDraftPr: ({ base, head, claim }: { base: string; head: string; claim: Record<string, unknown> }) => {
        expect(base).toBe("main");
        expect(head).toBe(BRANCH);
        expect(claim.changedFileCount).toBe(2);
      },
      verifyDraftPr: () => ({ number: 99 }),
    });
    expect(code).toBe(0);
    expect(pushed).toEqual([["push", "-u", "origin", BRANCH]]);
    expect(JSON.parse(stdout[0]!)).toMatchObject({ result: "pr-open", claimState: "pr-open", issueState: "agent:pr-open", pushSucceeded: true, draftPrCreated: true, pullRequestNumber: 99 });
    const updated = JSON.parse(await fs.readFile(path.join(h.state, "write-claims", "kyamada1928--BookShelf", "issue-12", "claim.json"), "utf8"));
    expect(updated.state).toBe("pr-open");
    expect(updated.pullRequestNumber).toBe(99);
  });

  it("does not create a PR when remote SHA mismatches", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { main } = await import("../scripts/publish-runner/run.mjs");
    const h = await harness({ env: { AGENT_KIT_ENABLE_REMOTE_PUBLISH: "1" } });
    let createPr = 0;
    const stdout: string[] = [];
    const code = main(["--repo-key", "fixture", "--issue", "12"], {
      ...h,
      stdout: (line: string) => stdout.push(line),
      stderr: () => {},
      installSignalHandlers: false,
      now: () => new Date("2026-07-28T01:00:00.000Z"),
      pushBranch: () => {},
      readRemoteSha: () => "3".repeat(40),
      createDraftPr: () => { createPr += 1; },
    });
    expect(code).not.toBe(0);
    expect(createPr).toBe(0);
    expect(JSON.parse(stdout[0]!).reasonCode).toBe("remote-sha-mismatch");
  });
});
