import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * End-to-end M-11c coverage against a real temporary Git repository and a fake
 * `gh`. The preserved worktree is seeded exactly the way M-11b leaves it:
 * detached at `baseCommitSha`, dirty, with a write claim in `implemented` that
 * records the change set digest and the diff summary.
 *
 * Nothing here touches a real GitHub repository or any checkout outside the
 * temporary directories.
 */

const tempDirs: string[] = [];
const restoreEnv = new Map<string, string | undefined>();
const itUnix = process.platform === "win32" ? it.skip : it;
const GITHUB_REPO = "acme/widgets";
const ISSUE_NUMBER = 12;
const RUN_ID = "m11b-run-1";
const BRANCH = "agent/issue-12-implementation";
const COMMIT_MESSAGE = `feat: implement issue #${ISSUE_NUMBER}`;

type FakeGhState = {
  repo: string;
  issue: { number: number; state: string; labels: string[]; body: string; pullRequest?: boolean };
  repoLabels: string[];
  permissions: Record<string, boolean>;
  viewerPermission: string;
  branches: string[];
  pulls: unknown[];
};

type Harness = {
  env: NodeJS.ProcessEnv;
  repoPath: string;
  stateRoot: string;
  worktreeRoot: string;
  worktreePath: string;
  lockRoot: string;
  ghJournal: string;
  ghState: string;
  baseSha: string;
  digest: string;
  changedFileCount: number;
  addedLines: number;
  deletedLines: number;
};

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-m11c-${prefix}-`));
  tempDirs.push(dir);
  return fs.realpath(dir);
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** The runner spawns `gh` with the inherited environment, so fixtures live on `process.env`. */
function setProcessEnv(key: string, value: string): void {
  if (!restoreEnv.has(key)) restoreEnv.set(key, process.env[key]);
  process.env[key] = value;
}

async function writeExecutable(file: string, lines: string[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${["#!/usr/bin/env node", ...lines].join("\n")}\n`, { mode: 0o755 });
}

/** Fake `gh`: serves only the endpoints the commit runner is allowed to call. */
const FAKE_GH = [
  'const fs = require("node:fs");',
  "const argv = process.argv.slice(2);",
  "const statePath = process.env.FAKE_GH_STATE;",
  'const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
  'fs.appendFileSync(process.env.FAKE_GH_JOURNAL, JSON.stringify(argv) + "\\n");',
  "const done = (value) => {",
  '  process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));',
  "  process.exit(0);",
  "};",
  "const notFound = () => {",
  '  process.stderr.write("gh: Not Found (HTTP 404)");',
  "  process.exit(1);",
  "};",
  'const issuePath = "repos/" + state.repo + "/issues/" + state.issue.number;',
  "const issueBody = () => {",
  "  const body = {",
  "    number: state.issue.number,",
  "    state: state.issue.state,",
  "    body: state.issue.body,",
  "    labels: state.issue.labels.map((name) => ({ name })),",
  "  };",
  '  if (state.issue.pullRequest) body.pull_request = { url: "https://example.invalid/pr" };',
  "  return body;",
  "};",
  'if (argv[0] === "api" && argv[1] === "user") done("octocat");',
  'if (argv[0] === "repo" && argv[1] === "view") {',
  "  done({ nameWithOwner: state.repo, viewerPermission: state.viewerPermission });",
  "}",
  'if (argv[0] === "api" && argv[1] === "repos/" + state.repo) done(state.permissions);',
  'if (argv[0] === "api" && argv[1] === "--method" && argv[2] === "PATCH" && argv[3] === issuePath) {',
  '  const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
  "  state.issue.labels = payload.labels;",
  "  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));",
  "  done(issueBody());",
  "}",
  'if (argv[0] === "api" && argv[1] === issuePath) done(issueBody());',
  'if (argv[0] === "api" && argv[1].startsWith("repos/" + state.repo + "/labels")) {',
  "  done(state.repoLabels.map((name) => ({ name })));",
  "}",
  'if (argv[0] === "api" && argv[1].startsWith("repos/" + state.repo + "/branches/")) {',
  '  const branch = decodeURIComponent(argv[1].split("/branches/")[1]);',
  "  if (!state.branches.includes(branch)) notFound();",
  "  done(branch);",
  "}",
  'if (argv[0] === "api" && argv[1].startsWith("repos/" + state.repo + "/pulls")) done(state.pulls);',
  'process.stderr.write("fake gh: unsupported invocation " + JSON.stringify(argv));',
  "process.exit(64);",
];

type HarnessOptions = {
  gh?: Partial<FakeGhState>;
  /** Exit code of the committed verification script. */
  verificationExit?: number;
  /** Omit `verificationCommands` from `.agent-kit.yml`. */
  withoutVerification?: boolean;
  /** Drop the local Git identity so `git commit` cannot resolve an author. */
  withoutGitIdentity?: boolean;
  /** Leave the worktree exactly as M-11b left it, or mutate it afterwards. */
  driftWorktree?: boolean;
  /** Extra fields written to the implemented claim fixture. */
  claim?: Record<string, unknown>;
};

async function setUpHarness(options: HarnessOptions = {}): Promise<Harness> {
  const workspace = await makeTempDir("workspace");
  const repoPath = path.join(workspace, "repo");
  const stateRoot = path.join(workspace, "state");
  const worktreeRoot = path.join(workspace, "worktrees");
  const lockRoot = path.join(workspace, "locks-root");
  const binDir = path.join(workspace, "bin");
  await fs.mkdir(repoPath);
  await fs.mkdir(stateRoot, { mode: 0o700 });
  await fs.mkdir(lockRoot, { mode: 0o700 });

  git(repoPath, ["init", "--initial-branch=main"]);
  git(repoPath, ["config", "user.email", "agent@example.invalid"]);
  git(repoPath, ["config", "user.name", "Agent Kit Test"]);
  await fs.writeFile(path.join(repoPath, "AGENTS.md"), "# Agent Instructions\n");
  await fs.writeFile(
    path.join(repoPath, ".agent-kit.yml"),
    [
      "schemaVersion: 1",
      "permissions:",
      "  protectedPaths:",
      "    - docs/protected/**",
      ...(options.withoutVerification
        ? []
        : ["verificationCommands:", "  - id: unit", "    argv:", "      - node", "      - scripts/verify.mjs"]),
      "",
    ].join("\n"),
  );
  await fs.mkdir(path.join(repoPath, "scripts"));
  await fs.writeFile(
    path.join(repoPath, "scripts/verify.mjs"),
    [
      'process.stdout.write("verification-output-must-not-be-printed");',
      `process.exit(${options.verificationExit ?? 0});`,
      "",
    ].join("\n"),
  );
  await fs.mkdir(path.join(repoPath, "src"));
  await fs.writeFile(path.join(repoPath, "src/app.ts"), "export const app = 1;\n");
  git(repoPath, ["add", "."]);
  git(repoPath, ["commit", "-m", "initial commit"]);
  git(repoPath, ["remote", "add", "origin", `https://github.com/${GITHUB_REPO}.git`]);
  const baseSha = git(repoPath, ["rev-parse", "HEAD"]);
  git(repoPath, ["update-ref", "refs/remotes/origin/main", baseSha]);
  if (options.withoutGitIdentity) {
    git(repoPath, ["config", "--unset", "user.email"]);
    git(repoPath, ["config", "--unset", "user.name"]);
  }

  // Reproduce the M-11b handoff: a detached, dirty, preserved worktree.
  const worktreePath = path.join(worktreeRoot, "acme--widgets", "write", `issue-${ISSUE_NUMBER}`, RUN_ID);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  git(repoPath, ["worktree", "add", "--detach", worktreePath, baseSha]);
  await fs.appendFile(path.join(worktreePath, "src/app.ts"), "export const added = 1;\n");
  await fs.writeFile(path.join(worktreePath, "src/created.ts"), "export const created = true;\nexport const two = 2;\n");

  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  const { computeChangeSetDigest } = await import("../scripts/write-runner/digest.mjs");
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  const { loadProjectProtectedPaths } = await import("../scripts/write-runner/protected-paths.mjs");
  const inspection = inspectWorkspaceChanges({
    worktreePath,
    projectProtectedPaths: loadProjectProtectedPaths(worktreePath),
  }) as { entries: unknown[]; changedFileCount: number; addedLines: number; deletedLines: number };
  const digest = computeChangeSetDigest(inspection.entries) as string;

  const ghState = path.join(workspace, "gh-state.json");
  const ghJournal = path.join(workspace, "gh-journal.jsonl");
  const state: FakeGhState = {
    repo: GITHUB_REPO,
    issue: {
      number: ISSUE_NUMBER,
      state: "open",
      labels: ["agent:implementing", "enhancement"],
      body: "Implement the feature.",
    },
    repoLabels: ["agent:write-approved", "agent:implementing", "agent:blocked", "agent:failed"],
    permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
    viewerPermission: "WRITE",
    branches: [],
    pulls: [],
    ...options.gh,
  };
  await fs.writeFile(ghState, JSON.stringify(state, null, 2));
  await fs.writeFile(ghJournal, "");

  const repoMap = path.join(workspace, "repo-map.json");
  await fs.writeFile(repoMap, JSON.stringify({ schemaVersion: 1, repositories: { widgets: repoPath } }, null, 2));
  await writeExecutable(path.join(binDir, "gh"), FAKE_GH);

  const readOnlyClaim = path.join(stateRoot, "claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
  await fs.mkdir(readOnlyClaim, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(readOnlyClaim, "claim.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runId: "read-only-run",
        pid: 4242,
        createdAt: "2026-07-27T00:00:00.000Z",
        state: "analyzed",
        repositoryOwner: "acme",
        repositoryName: "widgets",
        issueNumber: ISSUE_NUMBER,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const writeClaim = path.join(stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
  await fs.mkdir(writeClaim, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(writeClaim, "claim.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runId: RUN_ID,
        pid: 4242,
        createdAt: "2026-07-28T00:00:00.000Z",
        updatedAt: "2026-07-28T00:10:00.000Z",
        repositoryOwner: "acme",
        repositoryName: "widgets",
        issueNumber: ISSUE_NUMBER,
        state: "implemented",
        reasonCode: "implemented-pending-commit",
        baseCommitSha: baseSha,
        codexExitCode: 0,
        changeSetDigest: digest,
        changedFileCount: inspection.changedFileCount,
        addedLines: inspection.addedLines,
        deletedLines: inspection.deletedLines,
        ...options.claim,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  if (options.driftWorktree) {
    await fs.appendFile(path.join(worktreePath, "src/created.ts"), "export const drift = true;\n");
  }

  setProcessEnv("FAKE_GH_STATE", ghState);
  setProcessEnv("FAKE_GH_JOURNAL", ghJournal);

  return {
    repoPath,
    stateRoot,
    worktreeRoot,
    worktreePath,
    lockRoot,
    ghJournal,
    ghState,
    baseSha,
    digest,
    changedFileCount: inspection.changedFileCount,
    addedLines: inspection.addedLines,
    deletedLines: inspection.deletedLines,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "test",
      AGENT_KIT_GH_BIN_FOR_TEST: path.join(binDir, "gh"),
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: repoMap,
      AGENT_KIT_ALLOWED_REPOS: repoPath,
      AGENT_KIT_STATE_ROOT: stateRoot,
      AGENT_KIT_WORKTREE_ROOT: worktreeRoot,
      AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot,
      FAKE_GH_STATE: ghState,
      FAKE_GH_JOURNAL: ghJournal,
    },
  };
}

type RunOutcome = {
  exitCode: number;
  stdout: string[];
  stderr: string[];
  result: Record<string, unknown> | null;
};

async function runCommitRunner(
  harness: Harness,
  options: { argv?: string[]; env?: NodeJS.ProcessEnv } = {},
): Promise<RunOutcome> {
  // @ts-expect-error Runtime .mjs entry point is intentionally outside the TypeScript build.
  const { main } = await import("../scripts/commit-runner/run.mjs");
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await main(options.argv ?? ["--repo-key", "widgets", "--issue", String(ISSUE_NUMBER)], {
    env: { ...harness.env, ...options.env },
    gitPreflight: () => ({
      originUrl: `https://github.com/${GITHUB_REPO}.git`,
      currentBranch: "main",
      defaultBranch: "main",
      ahead: 0,
      behind: 0,
      sourceCommit: harness.baseSha,
    }),
    installSignalHandlers: false,
    stdout: (line: string) => stdout.push(line),
    stderr: (line: string) => stderr.push(line),
  }) as number;
  return {
    exitCode,
    stdout,
    stderr,
    result: stdout.length === 1 ? (JSON.parse(stdout[0] ?? "") as Record<string, unknown>) : null,
  };
}

const ENABLED = { AGENT_KIT_ENABLE_LOCAL_COMMIT: "1" };

async function readJournal(harness: Harness): Promise<string[][]> {
  const raw = await fs.readFile(harness.ghJournal, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

async function issueLabels(harness: Harness): Promise<string[]> {
  const state = JSON.parse(await fs.readFile(harness.ghState, "utf8")) as FakeGhState;
  return state.issue.labels;
}

async function readWriteClaim(harness: Harness): Promise<Record<string, unknown>> {
  const file = path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`, "claim.json");
  return JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
}

function patchCount(journal: string[][]): number {
  return journal.filter((argv) => argv.includes("PATCH")).length;
}

function localBranches(harness: Harness): string[] {
  return git(harness.repoPath, ["for-each-ref", "--format=%(refname)", "refs/heads/"]).split("\n").filter(Boolean);
}

function remoteBranches(harness: Harness): string[] {
  return git(harness.repoPath, ["for-each-ref", "--format=%(refname)", "refs/remotes/"]).split("\n").filter(Boolean);
}

afterEach(async () => {
  for (const [key, value] of restoreEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  restoreEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("commit runner success path", () => {
  itUnix("creates the fixed branch, runs verification, and commits exactly once", async () => {
    const harness = await setUpHarness();

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.result).toMatchObject({
      dryRun: false,
      eligible: true,
      result: "committed",
      reasonCode: "issue-committed",
      lockAcquired: true,
      writeClaimState: "committed",
      issueStateTransition: "none",
      branchCreated: true,
      branchName: BRANCH,
      commitCreated: true,
      verificationCommandCount: 1,
      verificationPassed: true,
      changedFileCount: harness.changedFileCount,
      changeSetDigest: harness.digest,
      worktreePreserved: true,
      pushed: false,
    });
    expect(outcome.result?.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(outcome.stdout.join("")).not.toContain("verification-output");

    const claim = await readWriteClaim(harness);
    expect(claim).toMatchObject({
      state: "committed",
      reasonCode: "issue-committed",
      branchName: BRANCH,
      commitSha: outcome.result?.commitSha,
      baseCommitSha: harness.baseSha,
      changeSetDigest: harness.digest,
    });
    expect(Object.keys(claim)).not.toContain("pullRequestNumber");
    expect(JSON.stringify(claim)).not.toContain(harness.repoPath);
    expect(JSON.stringify(claim)).not.toContain(harness.worktreePath);

    // Exactly one commit on the fixed branch, parented on the recorded base.
    expect(git(harness.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(BRANCH);
    expect(git(harness.worktreePath, ["rev-parse", "HEAD^"])).toBe(harness.baseSha);
    expect(git(harness.worktreePath, ["log", "-1", "--format=%B"])).toBe(COMMIT_MESSAGE);
    expect(git(harness.worktreePath, ["rev-list", "--count", `${harness.baseSha}..HEAD`])).toBe("1");
    expect(git(harness.worktreePath, ["status", "--porcelain"])).toBe("");

    // No push: the remote tracking refs and the source checkout are untouched.
    expect(localBranches(harness).sort()).toEqual(["refs/heads/agent/issue-12-implementation", "refs/heads/main"]);
    expect(remoteBranches(harness)).toEqual(["refs/remotes/origin/main"]);
    expect(git(harness.repoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(harness.baseSha);
    expect(git(harness.repoPath, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
    expect(git(harness.repoPath, ["status", "--porcelain"])).toBe("");

    // The Issue stays at agent:implementing: agent:pr-open belongs to M-11d.
    expect(await issueLabels(harness)).toEqual(["agent:implementing", "enhancement"]);
    const journal = await readJournal(harness);
    expect(patchCount(journal)).toBe(0);
    expect(JSON.stringify(journal)).not.toContain("pr");
    expect(fsSync.existsSync(path.join(harness.lockRoot, "locks", "codex-global.lock"))).toBe(false);
  });

  itUnix("reports an eligible dry run without creating a branch or a commit", async () => {
    const harness = await setUpHarness();

    const outcome = await runCommitRunner(harness, {
      argv: ["--repo-key", "widgets", "--issue", String(ISSUE_NUMBER), "--dry-run"],
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.result).toMatchObject({
      dryRun: true,
      eligible: true,
      result: "dry-run",
      reasonCode: "eligible-for-local-commit",
      lockAcquired: false,
      writeClaimState: "implemented",
      branchName: BRANCH,
      branchCreated: false,
      commitCreated: false,
      verificationCommandCount: 1,
      changeSetDigest: harness.digest,
      pushed: false,
    });
    expect((await readWriteClaim(harness)).state).toBe("implemented");
    expect(localBranches(harness)).toEqual(["refs/heads/main"]);
    expect(git(harness.worktreePath, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
    expect(patchCount(await readJournal(harness))).toBe(0);
  });

  itUnix("refuses a real run without the kill switch", async () => {
    const harness = await setUpHarness();

    const outcome = await runCommitRunner(harness);

    expect(outcome.exitCode).toBe(3);
    expect(outcome.result).toMatchObject({ result: "disabled", reasonCode: "local-commit-disabled" });
    expect((await readWriteClaim(harness)).state).toBe("implemented");
    expect(localBranches(harness)).toEqual(["refs/heads/main"]);
    expect(fsSync.existsSync(path.join(harness.lockRoot, "locks"))).toBe(false);
    expect(patchCount(await readJournal(harness))).toBe(0);
  });

  itUnix("commits a repaired checkpoint using the post-repair digest", async () => {
    const harness = await setUpHarness({
      claim: {
        preRepairDiffDigest: "b".repeat(64),
        repairAttemptCount: 1,
        repairState: "succeeded",
        verificationCheckpoint: "passed",
      },
    });
    const claimBefore = await readWriteClaim(harness);
    claimBefore.postRepairDiffDigest = harness.digest;
    await fs.writeFile(
      path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`, "claim.json"),
      `${JSON.stringify(claimBefore, null, 2)}\n`,
      { mode: 0o600 },
    );

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.result).toMatchObject({
      result: "committed",
      reasonCode: "issue-committed",
      changeSetDigest: harness.digest,
      verificationPassed: true,
    });
    const claim = await readWriteClaim(harness);
    expect(claim).toMatchObject({
      state: "committed",
      changeSetDigest: harness.digest,
      repairState: "succeeded",
      verificationCheckpoint: "passed",
    });
  });
});

describe("commit runner safe stops", () => {
  itUnix("blocks a drifted worktree before creating the branch", async () => {
    const harness = await setUpHarness({ driftWorktree: true });

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      result: "blocked",
      reasonCode: "preserved-worktree-drift",
      writeClaimState: "blocked",
      issueStateTransition: "implementing-to-blocked",
      branchCreated: false,
      commitCreated: false,
      worktreePreserved: true,
    });
    expect((await readWriteClaim(harness)).state).toBe("blocked");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:blocked"]);
    expect(localBranches(harness)).toEqual(["refs/heads/main"]);
    // The drifted worktree is preserved for a human: no reset, no delete.
    expect(fsSync.existsSync(harness.worktreePath)).toBe(true);
    expect(git(harness.worktreePath, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
    expect(git(harness.worktreePath, ["status", "--porcelain"])).not.toBe("");
  });

  itUnix("blocks a failing verification and keeps the branch without a commit", async () => {
    const harness = await setUpHarness({ verificationExit: 1 });

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      result: "blocked",
      reasonCode: "verification-failed",
      writeClaimState: "blocked",
      issueStateTransition: "implementing-to-blocked",
      branchCreated: true,
      branchName: BRANCH,
      verificationCommandCount: 1,
      verificationPassed: false,
      commitCreated: false,
      commitSha: null,
    });
    expect(outcome.stdout.join("")).not.toContain("verification-output");
    expect((await readWriteClaim(harness)).state).toBe("blocked");
    expect(Object.keys(await readWriteClaim(harness))).not.toContain("commitSha");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:blocked"]);
    // The branch exists but carries no commit, and the change set is preserved.
    expect(localBranches(harness).sort()).toEqual(["refs/heads/agent/issue-12-implementation", "refs/heads/main"]);
    expect(git(harness.worktreePath, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
    expect(git(harness.worktreePath, ["status", "--porcelain"])).not.toBe("");
  });

  itUnix("blocks when the project configures no verification command", async () => {
    const harness = await setUpHarness({ withoutVerification: true });

    const dryRun = await runCommitRunner(harness, {
      argv: ["--repo-key", "widgets", "--issue", String(ISSUE_NUMBER), "--dry-run"],
    });
    expect(dryRun.exitCode).toBe(11);
    expect(dryRun.result?.reasonCode).toBe("verification-command-missing");

    const outcome = await runCommitRunner(harness, { env: ENABLED });
    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      reasonCode: "verification-command-missing",
      writeClaimState: "blocked",
      commitCreated: false,
    });
    expect(git(harness.worktreePath, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
  });

  itUnix("blocks when the fixed branch already exists locally and mutates nothing", async () => {
    const harness = await setUpHarness();
    git(harness.repoPath, ["branch", BRANCH, harness.baseSha]);

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      result: "blocked",
      reasonCode: "branch-already-exists",
      lockAcquired: false,
      branchCreated: false,
      commitCreated: false,
    });
    // The conflict is detected before the lock, so the claim keeps M-11b's state.
    expect((await readWriteClaim(harness)).state).toBe("implemented");
    expect(await issueLabels(harness)).toEqual(["agent:implementing", "enhancement"]);
    expect(patchCount(await readJournal(harness))).toBe(0);
  });

  itUnix("blocks when an open pull request already uses the fixed branch", async () => {
    const harness = await setUpHarness({ gh: { pulls: [{ number: 44 }] } });

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("open-pr-already-exists");
    expect((await readWriteClaim(harness)).state).toBe("implemented");
  });

  itUnix("blocks when the Git identity is unavailable", async () => {
    const harness = await setUpHarness({ withoutGitIdentity: true });

    const outcome = await runCommitRunner(harness, {
      env: { ...ENABLED, HOME: harness.stateRoot },
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      reasonCode: "git-identity-missing",
      writeClaimState: "blocked",
      branchCreated: false,
      commitCreated: false,
    });
    expect(localBranches(harness)).toEqual(["refs/heads/main"]);
  });

  itUnix("blocks when the preserved worktree is gone", async () => {
    const harness = await setUpHarness();
    git(harness.repoPath, ["worktree", "remove", "--force", harness.worktreePath]);

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("preserved-worktree-missing");
    expect((await readWriteClaim(harness)).state).toBe("blocked");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:blocked"]);
  });

  itUnix("blocks when the issue left agent:implementing", async () => {
    const harness = await setUpHarness({
      gh: {
        issue: { number: ISSUE_NUMBER, state: "open", labels: ["agent:blocked"], body: "stopped by a human" },
      },
    });

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("issue-state-changed-during-run");
    expect((await readWriteClaim(harness)).state).toBe("implemented");
    expect(localBranches(harness)).toEqual(["refs/heads/main"]);
  });

  itUnix("gives up when the global execution lock is held by another action", async () => {
    const harness = await setUpHarness();
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireGlobalLock } = await import("../scripts/codex-runner/lock.mjs");
    const lock = acquireGlobalLock(
      { action: "issue-workspace-write", githubRepo: GITHUB_REPO, issueNumber: 99 },
      { env: harness.env },
    );

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(6);
    expect((await readWriteClaim(harness)).state).toBe("implemented");
    expect(localBranches(harness)).toEqual(["refs/heads/main"]);
    expect(lock.release()).toBe(true);
  });

  itUnix("fails when the repository is missing a write lifecycle label", async () => {
    const harness = await setUpHarness({
      gh: { repoLabels: ["agent:write-approved", "agent:blocked", "agent:failed"] },
    });

    const outcome = await runCommitRunner(harness, { env: ENABLED });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.stderr.join("\n")).toContain("Write lifecycle labels are incomplete");
    expect((await readWriteClaim(harness)).state).toBe("blocked");
    expect(await issueLabels(harness)).toEqual(["agent:implementing", "enhancement"]);
    expect(localBranches(harness)).toEqual(["refs/heads/main"]);
  });
});
