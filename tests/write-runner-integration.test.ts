import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * End-to-end M-11b coverage against a real temporary Git repository, a fake `gh`
 * and a fake `codex`. Nothing here touches a real GitHub repository, a real
 * Codex install, or any checkout outside the temporary directories.
 */

const tempDirs: string[] = [];
const restoreEnv = new Map<string, string | undefined>();
const itUnix = process.platform === "win32" ? it.skip : it;
const GITHUB_REPO = "acme/widgets";
const ISSUE_NUMBER = 12;
const ISSUE_BODY_CANARY = "canary-issue-body-must-not-be-printed";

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
  lockRoot: string;
  ghJournal: string;
  ghState: string;
  codexPrompt: string;
  codexArgv: string;
  codexSigtermMarker: string;
  baseSha: string;
};

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-m11b-${prefix}-`));
  tempDirs.push(dir);
  return fs.realpath(dir);
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * The runner spawns `gh` and `codex` with the inherited process environment, so
 * the fixture channel has to live on `process.env` and be restored afterwards.
 */
function setProcessEnv(key: string, value: string): void {
  if (!restoreEnv.has(key)) restoreEnv.set(key, process.env[key]);
  process.env[key] = value;
}

async function writeExecutable(file: string, lines: string[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${["#!/usr/bin/env node", ...lines].join("\n")}\n`, { mode: 0o755 });
}

/** Fake `gh`: serves only the endpoints the write runner is allowed to call. */
const FAKE_GH = [
  'const fs = require("node:fs");',
  'const argv = process.argv.slice(2);',
  'const statePath = process.env.FAKE_GH_STATE;',
  'const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
  'fs.appendFileSync(process.env.FAKE_GH_JOURNAL, JSON.stringify(argv) + "\\n");',
  'const done = (value) => {',
  '  process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));',
  '  process.exit(0);',
  '};',
  'const notFound = () => {',
  '  process.stderr.write("gh: Not Found (HTTP 404)");',
  '  process.exit(1);',
  '};',
  'const issuePath = "repos/" + state.repo + "/issues/" + state.issue.number;',
  'const issueBody = () => {',
  '  const body = {',
  '    number: state.issue.number,',
  '    state: state.issue.state,',
  '    body: state.issue.body,',
  '    labels: state.issue.labels.map((name) => ({ name })),',
  '  };',
  '  if (state.issue.pullRequest) body.pull_request = { url: "https://example.invalid/pr" };',
  '  return body;',
  '};',
  'if (argv[0] === "api" && argv[1] === "user") done("octocat");',
  'if (argv[0] === "repo" && argv[1] === "view") {',
  '  done({ nameWithOwner: state.repo, viewerPermission: state.viewerPermission });',
  '}',
  'if (argv[0] === "api" && argv[1] === "repos/" + state.repo) done(state.permissions);',
  'if (argv[0] === "api" && argv[1] === "--method" && argv[2] === "PATCH" && argv[3] === issuePath) {',
  '  const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
  '  state.issue.labels = payload.labels;',
  '  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));',
  '  done(issueBody());',
  '}',
  'if (argv[0] === "api" && argv[1] === issuePath) done(issueBody());',
  'if (argv[0] === "api" && argv[1].startsWith("repos/" + state.repo + "/labels")) {',
  '  done(state.repoLabels.map((name) => ({ name })));',
  '}',
  'if (argv[0] === "api" && argv[1].startsWith("repos/" + state.repo + "/branches/")) {',
  '  const branch = decodeURIComponent(argv[1].split("/branches/")[1]);',
  '  if (!state.branches.includes(branch)) notFound();',
  '  done(branch);',
  '}',
  'if (argv[0] === "api" && argv[1].startsWith("repos/" + state.repo + "/pulls")) done(state.pulls);',
  'process.stderr.write("fake gh: unsupported invocation " + JSON.stringify(argv));',
  'process.exit(64);',
];

/** Fake `codex`: records its argv and prompt, then edits the worktree per mode. */
const FAKE_CODEX = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const prompt = fs.readFileSync(0, "utf8");',
  'fs.writeFileSync(process.env.FAKE_CODEX_PROMPT, prompt);',
  'fs.appendFileSync(process.env.FAKE_CODEX_ARGV, JSON.stringify(process.argv.slice(2)) + "\\n");',
  'fs.appendFileSync(process.env.FAKE_CODEX_ARGV, JSON.stringify({ cwd: process.cwd() }) + "\\n");',
  'const mode = process.env.FAKE_CODEX_MODE || "edit";',
  'const at = (rel) => path.join(process.cwd(), rel);',
  'if (mode === "edit") {',
  '  fs.appendFileSync(at("src/app.ts"), "export const added = 1;\\n");',
  '  fs.writeFileSync(at("src/created.ts"), "export const created = true;\\nexport const two = 2;\\n");',
  '}',
  'if (mode === "protected") fs.appendFileSync(at("AGENTS.md"), "\\nrewritten by the agent\\n");',
  'if (mode === "workflow") {',
  '  fs.mkdirSync(at(".github/workflows"), { recursive: true });',
  '  fs.writeFileSync(at(".github/workflows/evil.yml"), "on: push\\n");',
  '}',
  'if (mode === "secret") fs.writeFileSync(at("credentials.json"), "{}\\n");',
  'if (mode === "symlink") fs.symlinkSync("/etc/hosts", at("hosts-link"));',
  'if (mode === "budget") {',
  '  for (let index = 0; index < 25; index += 1) {',
  '    fs.writeFileSync(at("src/generated-" + index + ".ts"), "export const value = " + index + ";\\n");',
  '  }',
  '}',
  'if (mode === "nonzero") {',
  '  fs.appendFileSync(at("src/app.ts"), "partial\\n");',
  '  process.stderr.write("codex failed with a secret token value");',
  '  process.exit(3);',
  '}',
  'if (mode === "sigterm") {',
  '  fs.appendFileSync(at("src/app.ts"), "partial\\n");',
  '  process.kill(process.pid, "SIGTERM");',
  '}',
  'if (mode === "output-overflow") {',
  '  fs.appendFileSync(at("src/app.ts"), "partial\\n");',
  '  process.stdout.write("x".repeat(2_000_000));',
  '  process.exit(0);',
  '}',
  'if (mode === "huge-stdout-edit") {',
  '  fs.appendFileSync(at("src/app.ts"), "export const added = 1;\\n");',
  '  process.stdout.write("stdout secret token ".repeat(120_000), () => process.exit(0));',
  '  return;',
  '}',
  'if (mode === "huge-stderr-edit") {',
  '  fs.appendFileSync(at("src/app.ts"), "export const added = 1;\\n");',
  '  process.stderr.write("stderr secret token ".repeat(120_000), () => process.exit(0));',
  '  return;',
  '}',
  'if (mode === "wait-for-timeout") {',
  '  process.on("SIGTERM", () => {',
  '    fs.writeFileSync(process.env.FAKE_CODEX_SIGTERM_MARKER, "terminated");',
  '    process.exit(143);',
  '  });',
  '  setInterval(() => {}, 1000);',
  '  return;',
  '}',
  'process.exit(0);',
];

async function setUpHarness(overrides: Partial<FakeGhState> = {}): Promise<Harness> {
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
    ["schemaVersion: 1", "permissions:", "  protectedPaths:", "    - docs/protected/**", ""].join("\n"),
  );
  await fs.mkdir(path.join(repoPath, "src"));
  await fs.writeFile(path.join(repoPath, "src/app.ts"), "export const app = 1;\n");
  await fs.mkdir(path.join(repoPath, "docs/protected"), { recursive: true });
  await fs.writeFile(path.join(repoPath, "docs/protected/policy.md"), "# Policy\n");
  git(repoPath, ["add", "."]);
  git(repoPath, ["commit", "-m", "initial commit"]);
  git(repoPath, ["remote", "add", "origin", `https://github.com/${GITHUB_REPO}.git`]);
  const baseSha = git(repoPath, ["rev-parse", "HEAD"]);
  git(repoPath, ["update-ref", "refs/remotes/origin/main", baseSha]);

  const ghState = path.join(workspace, "gh-state.json");
  const ghJournal = path.join(workspace, "gh-journal.jsonl");
  const codexPrompt = path.join(workspace, "codex-prompt.txt");
  const codexArgv = path.join(workspace, "codex-argv.jsonl");
  const codexSigtermMarker = path.join(workspace, "codex-sigterm-marker.txt");
  const state: FakeGhState = {
    repo: GITHUB_REPO,
    issue: {
      number: ISSUE_NUMBER,
      state: "open",
      labels: ["agent:write-approved", "enhancement"],
      body: `Implement the feature. ${ISSUE_BODY_CANARY}`,
    },
    repoLabels: ["agent:write-approved", "agent:implementing", "agent:blocked", "agent:failed"],
    permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
    viewerPermission: "WRITE",
    branches: [],
    pulls: [],
    ...overrides,
  };
  await fs.writeFile(ghState, JSON.stringify(state, null, 2));
  await fs.writeFile(ghJournal, "");
  await fs.writeFile(codexArgv, "");

  const repoMap = path.join(workspace, "repo-map.json");
  await fs.writeFile(
    repoMap,
    JSON.stringify({ schemaVersion: 1, repositories: { widgets: repoPath } }, null, 2),
  );

  await writeExecutable(path.join(binDir, "gh"), FAKE_GH);
  await writeExecutable(path.join(binDir, "codex"), FAKE_CODEX);

  // A completed M-10 read-only analysis is a precondition for any write run.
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

  setProcessEnv("FAKE_GH_STATE", ghState);
  setProcessEnv("FAKE_GH_JOURNAL", ghJournal);
  setProcessEnv("FAKE_CODEX_PROMPT", codexPrompt);
  setProcessEnv("FAKE_CODEX_ARGV", codexArgv);
  setProcessEnv("FAKE_CODEX_SIGTERM_MARKER", codexSigtermMarker);
  setProcessEnv("FAKE_CODEX_MODE", "noop");

  return {
    repoPath,
    stateRoot,
    worktreeRoot,
    lockRoot,
    ghJournal,
    ghState,
    codexPrompt,
    codexArgv,
    codexSigtermMarker,
    baseSha,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "test",
      AGENT_KIT_GH_BIN_FOR_TEST: path.join(binDir, "gh"),
      AGENT_KIT_CODEX_BIN_FOR_TEST: path.join(binDir, "codex"),
      AGENT_KIT_OPENCLAW_REPO_MAP_FILE: repoMap,
      AGENT_KIT_ALLOWED_REPOS: repoPath,
      AGENT_KIT_STATE_ROOT: stateRoot,
      AGENT_KIT_WORKTREE_ROOT: worktreeRoot,
      AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot,
      FAKE_GH_STATE: ghState,
      FAKE_GH_JOURNAL: ghJournal,
      FAKE_CODEX_PROMPT: codexPrompt,
      FAKE_CODEX_ARGV: codexArgv,
      FAKE_CODEX_SIGTERM_MARKER: codexSigtermMarker,
    },
  };
}

type RunOutcome = {
  exitCode: number;
  stdout: string[];
  stderr: string[];
  result: Record<string, unknown> | null;
};

async function runWriteRunner(
  harness: Harness,
  options: {
    argv?: string[];
    env?: NodeJS.ProcessEnv;
    codexMode?: string;
    runCodex?: (options: { cwd: string }) => Record<string, unknown>;
  } = {},
): Promise<RunOutcome> {
  // @ts-expect-error Runtime .mjs entry point is intentionally outside the TypeScript build.
  const { main } = await import("../scripts/write-runner/run.mjs");
  const stdout: string[] = [];
  const stderr: string[] = [];
  if (options.codexMode) setProcessEnv("FAKE_CODEX_MODE", options.codexMode);
  const env = { ...harness.env, ...options.env };
  if (options.codexMode) env.FAKE_CODEX_MODE = options.codexMode;
  const exitCode = await main(options.argv ?? ["--repo-key", "widgets", "--issue", String(ISSUE_NUMBER)], {
    env,
    gitPreflight: () => ({
      originUrl: `https://github.com/${GITHUB_REPO}.git`,
      currentBranch: "main",
      defaultBranch: "main",
      ahead: 0,
      behind: 0,
      sourceCommit: harness.baseSha,
    }),
    installSignalHandlers: false,
    ...(options.runCodex ? { runCodex: options.runCodex } : {}),
    stdout: (line: string) => stdout.push(line),
    stderr: (line: string) => stderr.push(line),
  });
  return {
    exitCode,
    stdout,
    stderr,
    result: stdout.length === 1 ? (JSON.parse(stdout[0] ?? "") as Record<string, unknown>) : null,
  };
}

async function runWriteRunnerDirect(
  harness: Harness,
  options: {
    env?: NodeJS.ProcessEnv;
    resumeRunId?: string;
    codexMode?: string;
  } = {},
): Promise<Record<string, unknown>> {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  const { runWriteRunner: run } = await import("../scripts/write-runner/run.mjs");
  if (options.codexMode) setProcessEnv("FAKE_CODEX_MODE", options.codexMode);
  const env = { ...harness.env, ...options.env };
  if (options.codexMode) env.FAKE_CODEX_MODE = options.codexMode;
  return run({
    repoKey: "widgets",
    issueNumber: ISSUE_NUMBER,
    env,
    resumeRunId: options.resumeRunId,
    gitPreflight: () => ({
      originUrl: `https://github.com/${GITHUB_REPO}.git`,
      currentBranch: "main",
      defaultBranch: "main",
      ahead: 0,
      behind: 0,
      sourceCommit: harness.baseSha,
    }),
    installSignalHandlers: false,
  });
}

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

async function readWriteClaim(harness: Harness): Promise<Record<string, unknown> | null> {
  const file = path.join(
    harness.stateRoot,
    "write-claims",
    "acme--widgets",
    `issue-${ISSUE_NUMBER}`,
    "claim.json",
  );
  if (!fsSync.existsSync(file)) return null;
  return JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
}

function worktreePaths(harness: Harness): string[] {
  const base = path.join(harness.worktreeRoot, "acme--widgets", "write", `issue-${ISSUE_NUMBER}`);
  if (!fsSync.existsSync(base)) return [];
  return fsSync.readdirSync(base).map((entry) => path.join(base, entry));
}

function patchCount(journal: string[][]): number {
  return journal.filter((argv) => argv.includes("PATCH")).length;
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

describe("write runner kill switch", () => {
  itUnix("refuses a real run without the kill switch and mutates nothing", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness);

    expect(outcome.exitCode).toBe(3);
    expect(outcome.result).toMatchObject({
      result: "disabled",
      reasonCode: "workspace-write-disabled",
      lockAcquired: false,
      writeClaimCreated: false,
      issueStateTransition: "none",
      worktreePreserved: false,
    });
    expect(await readWriteClaim(harness)).toBeNull();
    expect(worktreePaths(harness)).toEqual([]);
    expect(fsSync.existsSync(path.join(harness.lockRoot, "locks"))).toBe(false);
    expect(patchCount(await readJournal(harness))).toBe(0);
    expect(fsSync.existsSync(harness.codexPrompt)).toBe(false);
    expect(await issueLabels(harness)).toEqual(["agent:write-approved", "enhancement"]);
    expect(outcome.stderr.join("\n")).not.toContain("AGENT_KIT_ENABLE_WORKSPACE_WRITE=");
  });

  itUnix("rejects a kill switch value that is not exactly 1", async () => {
    const harness = await setUpHarness();

    for (const value of ["", "0", "true", "yes", " 1", "1 ", "11"]) {
      const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: value } });
      expect(outcome.exitCode).toBe(3);
      expect(outcome.result?.reasonCode).toBe("workspace-write-disabled");
    }
    expect(await readWriteClaim(harness)).toBeNull();
  });

  itUnix("allows a dry run without the kill switch and stays read-only", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      argv: ["--repo-key", "widgets", "--issue", String(ISSUE_NUMBER), "--dry-run"],
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.result).toMatchObject({
      dryRun: true,
      eligible: true,
      result: "dry-run",
      reasonCode: null,
      lockAcquired: false,
      writeClaimCreated: false,
      issueStateTransition: "none",
      changeSetDigest: null,
    });
    expect(await readWriteClaim(harness)).toBeNull();
    expect(worktreePaths(harness)).toEqual([]);
    expect(patchCount(await readJournal(harness))).toBe(0);
    expect(fsSync.existsSync(harness.codexPrompt)).toBe(false);
    expect(outcome.stdout.join("")).not.toContain(ISSUE_BODY_CANARY);
  });

  itUnix("reports the blocking reason in a dry run without the write approval label", async () => {
    const harness = await setUpHarness({
      issue: {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:ready"],
        body: "not approved yet",
      },
    });

    const outcome = await runWriteRunner(harness, {
      argv: ["--repo-key", "widgets", "--issue", String(ISSUE_NUMBER), "--dry-run"],
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      dryRun: true,
      eligible: false,
      reasonCode: "write-approval-missing",
    });
  });
});

describe("write runner successful workspace write", () => {
  itUnix("implements the issue, keeps it at agent:implementing, and creates no branch", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "edit",
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.result).toMatchObject({
      dryRun: false,
      eligible: true,
      result: "implemented",
      lockAcquired: true,
      writeClaimCreated: true,
      writeClaimState: "implemented",
      issueStateTransition: "write-approved-to-implementing",
      codexExitCode: 0,
      changedFileCount: 2,
      addedLines: 3,
      deletedLines: 0,
      worktreePreserved: true,
    });
    expect(outcome.result?.changeSetDigest).toMatch(/^[0-9a-f]{64}$/);

    const claim = await readWriteClaim(harness);
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { approvalContextDigest, issueBodyDigest } = await import("../scripts/write-pipeline/resume.mjs");
    expect(claim).toMatchObject({
      state: "implemented",
      baseCommitSha: harness.baseSha,
      codexExitCode: 0,
      changedFileCount: 2,
      changeSetDigest: outcome.result?.changeSetDigest,
      approvalContextDigest: approvalContextDigest({
        owner: "acme",
        name: "widgets",
        issueNumber: ISSUE_NUMBER,
        issueBodyDigest: issueBodyDigest(`Implement the feature. ${ISSUE_BODY_CANARY}`),
        baseCommitSha: harness.baseSha,
      }),
    });
    expect(JSON.stringify(claim)).not.toContain(ISSUE_BODY_CANARY);
    expect(JSON.stringify(claim)).not.toContain(harness.repoPath);
    expect(JSON.stringify(claim)).not.toContain("AGENT_KIT");
    expect(Object.keys(claim ?? {})).not.toContain("branchName");
    expect(Object.keys(claim ?? {})).not.toContain("commitSha");
    expect(Object.keys(claim ?? {})).not.toContain("pullRequestNumber");
    expect(JSON.stringify(claim)).not.toContain(harness.repoPath);

    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:implementing"]);
    expect(patchCount(await readJournal(harness))).toBe(1);

    // M-11b hands a dirty, detached worktree to M-11c: no branch, no commit, no push.
    const worktree = worktreePaths(harness)[0] ?? "";
    expect(worktree).toBeTruthy();
    expect(git(worktree, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
    expect(git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    expect(git(worktree, ["status", "--porcelain"])).not.toBe("");
    expect(git(harness.repoPath, ["for-each-ref", "--format=%(refname)", "refs/heads/"])).toBe("refs/heads/main");
    expect(git(harness.repoPath, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
    expect(git(harness.repoPath, ["status", "--porcelain"])).toBe("");

    // The lock is released even though the worktree is preserved.
    expect(fsSync.existsSync(path.join(harness.lockRoot, "locks", "codex-global.lock"))).toBe(false);
  });

  itUnix("passes a fixed argv and a trusted prompt that quarantines the issue body", async () => {
    const harness = await setUpHarness();

    await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" }, codexMode: "edit" });

    const argvLines = (await fs.readFile(harness.codexArgv, "utf8")).split("\n").filter(Boolean);
    expect(JSON.parse(argvLines[0] ?? "")).toEqual([
      "exec",
      "-c",
      'approval_policy="never"',
      "--sandbox",
      "workspace-write",
      "-",
    ]);
    const worktree = worktreePaths(harness)[0] ?? "";
    expect(JSON.parse(argvLines[1] ?? "")).toEqual({ cwd: await fs.realpath(worktree) });

    const prompt = await fs.readFile(harness.codexPrompt, "utf8");
    expect(prompt).toContain("----- BEGIN UNTRUSTED ISSUE BODY -----");
    expect(prompt).toContain(ISSUE_BODY_CANARY);
    expect(prompt.indexOf("Do not commit.")).toBeLessThan(prompt.indexOf(ISSUE_BODY_CANARY));
    expect(prompt).toContain("Do not push.");
    expect(prompt).toContain("agent/issue-12-implementation");
    expect(prompt).not.toContain(harness.repoPath);
  });

  itUnix("resumes a clean pre-implementation interruption with the same runId, claim, and worktree", async () => {
    const harness = await setUpHarness({
      issue: {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:implementing", "enhancement"],
        body: `Implement the feature. ${ISSUE_BODY_CANARY}`,
      },
    });
    const runId = "2026-07-30T16-04-17-672Z-57674-1679b096";
    const worktree = path.join(harness.worktreeRoot, "acme--widgets", "write", `issue-${ISSUE_NUMBER}`, runId);
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    git(harness.repoPath, ["worktree", "add", "--detach", worktree, "origin/main"]);
    const claimDir = path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
    await fs.mkdir(claimDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          pid: 4242,
          createdAt: "2026-07-30T16:04:17.672Z",
          updatedAt: "2026-07-30T16:04:18.000Z",
          repositoryOwner: "acme",
          repositoryName: "widgets",
          issueNumber: ISSUE_NUMBER,
          state: "implementing",
          baseCommitSha: harness.baseSha,
          executionStage: "worktree-created",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const result = await runWriteRunnerDirect(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      resumeRunId: runId,
      codexMode: "edit",
    });

    expect(result).toMatchObject({
      result: "implemented",
      writeClaimState: "implemented",
      issueStateTransition: "resume-implementing",
      codexExitCode: 0,
      changedFileCount: 2,
    });
    expect(worktreePaths(harness)).toEqual([worktree]);
    const claim = await readWriteClaim(harness);
    expect(claim).toMatchObject({
      runId,
      state: "implemented",
      executionStage: "implementation-completed",
      codexExitCode: 0,
      changedFileCount: 2,
    });
    expect(patchCount(await readJournal(harness))).toBe(0);
  });

  itUnix("reconciles a stale same-attempt global lock during clean pre-implementation resume", async () => {
    const harness = await setUpHarness({
      issue: {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:implementing", "enhancement"],
        body: `Implement the feature. ${ISSUE_BODY_CANARY}`,
      },
    });
    const runId = "2026-07-30T16-04-17-672Z-57674-1679b096";
    const worktree = path.join(harness.worktreeRoot, "acme--widgets", "write", `issue-${ISSUE_NUMBER}`, runId);
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    git(harness.repoPath, ["worktree", "add", "--detach", worktree, "origin/main"]);
    const claimDir = path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
    await fs.mkdir(claimDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          pid: 999999,
          createdAt: "2026-07-30T16:04:17.672Z",
          updatedAt: "2026-07-30T16:04:18.000Z",
          repositoryOwner: "acme",
          repositoryName: "widgets",
          issueNumber: ISSUE_NUMBER,
          state: "implementing",
          baseCommitSha: harness.baseSha,
          executionStage: "worktree-created",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const lockDir = path.join(harness.lockRoot, "locks", "codex-global.lock");
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, "metadata.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          pid: 999999,
          startedAt: "2026-07-30T16:04:21.562Z",
          action: "issue-workspace-write",
          githubRepo: GITHUB_REPO,
          issueNumber: ISSUE_NUMBER,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const result = await runWriteRunnerDirect(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      resumeRunId: runId,
      codexMode: "edit",
    });

    expect(result).toMatchObject({
      result: "implemented",
      writeClaimState: "implemented",
      staleLockRecovered: true,
    });
    expect(fsSync.existsSync(lockDir)).toBe(false);
  });

  itUnix("does not reconcile a stale global lock for a different repo or issue", async () => {
    const harness = await setUpHarness({
      issue: {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:implementing", "enhancement"],
        body: `Implement the feature. ${ISSUE_BODY_CANARY}`,
      },
    });
    const runId = "2026-07-30T16-04-17-672Z-57674-1679b096";
    const worktree = path.join(harness.worktreeRoot, "acme--widgets", "write", `issue-${ISSUE_NUMBER}`, runId);
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    git(harness.repoPath, ["worktree", "add", "--detach", worktree, "origin/main"]);
    const claimDir = path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
    await fs.mkdir(claimDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          pid: 999999,
          createdAt: "2026-07-30T16:04:17.672Z",
          updatedAt: "2026-07-30T16:04:18.000Z",
          repositoryOwner: "acme",
          repositoryName: "widgets",
          issueNumber: ISSUE_NUMBER,
          state: "implementing",
          baseCommitSha: harness.baseSha,
          executionStage: "worktree-created",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const lockDir = path.join(harness.lockRoot, "locks", "codex-global.lock");
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, "metadata.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          pid: 999999,
          startedAt: "2026-07-30T16:04:21.562Z",
          action: "issue-workspace-write",
          githubRepo: "acme/other",
          issueNumber: ISSUE_NUMBER,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    await expect(
      runWriteRunnerDirect(harness, {
        env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
        resumeRunId: runId,
        codexMode: "edit",
      }),
    ).rejects.toMatchObject({ reasonCode: "global-execution-lock-conflict" });
    expect(fsSync.existsSync(lockDir)).toBe(true);
  });

  itUnix("does not reconcile a live same-attempt global lock", async () => {
    const harness = await setUpHarness({
      issue: {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:implementing", "enhancement"],
        body: `Implement the feature. ${ISSUE_BODY_CANARY}`,
      },
    });
    const runId = "2026-07-30T16-04-17-672Z-57674-1679b096";
    const worktree = path.join(harness.worktreeRoot, "acme--widgets", "write", `issue-${ISSUE_NUMBER}`, runId);
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    git(harness.repoPath, ["worktree", "add", "--detach", worktree, "origin/main"]);
    const claimDir = path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
    await fs.mkdir(claimDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          pid: process.pid,
          createdAt: "2026-07-30T16:04:17.672Z",
          updatedAt: "2026-07-30T16:04:18.000Z",
          repositoryOwner: "acme",
          repositoryName: "widgets",
          issueNumber: ISSUE_NUMBER,
          state: "implementing",
          baseCommitSha: harness.baseSha,
          executionStage: "worktree-created",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const lockDir = path.join(harness.lockRoot, "locks", "codex-global.lock");
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, "metadata.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          pid: process.pid,
          startedAt: "2026-07-30T16:04:21.562Z",
          action: "issue-workspace-write",
          githubRepo: GITHUB_REPO,
          issueNumber: ISSUE_NUMBER,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    await expect(
      runWriteRunnerDirect(harness, {
        env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
        resumeRunId: runId,
        codexMode: "edit",
      }),
    ).rejects.toMatchObject({ reasonCode: "global-execution-lock-conflict" });
    expect(fsSync.existsSync(lockDir)).toBe(true);
  });

  itUnix("does not reconcile malformed global lock metadata", async () => {
    const harness = await setUpHarness({
      issue: {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:implementing", "enhancement"],
        body: `Implement the feature. ${ISSUE_BODY_CANARY}`,
      },
    });
    const runId = "2026-07-30T16-04-17-672Z-57674-1679b096";
    const worktree = path.join(harness.worktreeRoot, "acme--widgets", "write", `issue-${ISSUE_NUMBER}`, runId);
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    git(harness.repoPath, ["worktree", "add", "--detach", worktree, "origin/main"]);
    const claimDir = path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
    await fs.mkdir(claimDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          pid: 999999,
          createdAt: "2026-07-30T16:04:17.672Z",
          updatedAt: "2026-07-30T16:04:18.000Z",
          repositoryOwner: "acme",
          repositoryName: "widgets",
          issueNumber: ISSUE_NUMBER,
          state: "implementing",
          baseCommitSha: harness.baseSha,
          executionStage: "worktree-created",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const lockDir = path.join(harness.lockRoot, "locks", "codex-global.lock");
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(path.join(lockDir, "metadata.json"), "{not json", { mode: 0o600 });

    await expect(
      runWriteRunnerDirect(harness, {
        env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
        resumeRunId: runId,
        codexMode: "edit",
      }),
    ).rejects.toMatchObject({ reasonCode: "global-execution-lock-conflict" });
    expect(fsSync.existsSync(lockDir)).toBe(true);
  });
});

describe("workspace-write Codex process handling", () => {
  itUnix("drains and truncates huge stdout without terminating Codex", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runWorkspaceWriteCodex } = await import("../scripts/write-runner/codex.mjs");
    const harness = await setUpHarness();

    const result = await runWorkspaceWriteCodex({
      cwd: harness.repoPath,
      prompt: "test prompt",
      env: { ...harness.env, FAKE_CODEX_MODE: "huge-stdout-edit" },
      timeoutMs: 5_000,
    });

    expect(result).toMatchObject({
      exitCode: 0,
      terminationKind: "exit-zero",
      outputTruncated: true,
      retainedOutputBytes: 65_536,
      timedOut: false,
      spawnFailed: false,
    });
  });

  itUnix("drains and truncates huge stderr without terminating Codex", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runWorkspaceWriteCodex } = await import("../scripts/write-runner/codex.mjs");
    const harness = await setUpHarness();

    const result = await runWorkspaceWriteCodex({
      cwd: harness.repoPath,
      prompt: "test prompt",
      env: { ...harness.env, FAKE_CODEX_MODE: "huge-stderr-edit" },
      timeoutMs: 5_000,
    });

    expect(result).toMatchObject({
      exitCode: 0,
      terminationKind: "exit-zero",
      outputTruncated: true,
      retainedOutputBytes: 65_536,
      timedOut: false,
      spawnFailed: false,
    });
  });

  itUnix("terminates Codex on timeout and classifies it as timeout", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { runWorkspaceWriteCodex } = await import("../scripts/write-runner/codex.mjs");
    const harness = await setUpHarness();

    const result = await runWorkspaceWriteCodex({
      cwd: harness.repoPath,
      prompt: "test prompt",
      env: { ...harness.env, FAKE_CODEX_MODE: "wait-for-timeout" },
      timeoutMs: 250,
    });

    expect(result).toMatchObject({
      exitCode: 143,
      terminationKind: "timeout",
      timedOut: true,
      spawnFailed: false,
    });
  });
});

describe("write runner safe stops", () => {
  itUnix("blocks a protected path change and moves the issue to agent:blocked", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "protected",
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      result: "blocked",
      reasonCode: "protected-path-changed",
      writeClaimState: "blocked",
      issueStateTransition: "write-approved-to-implementing-to-blocked",
      worktreePreserved: true,
      changeSetDigest: null,
    });
    expect((await readWriteClaim(harness))?.state).toBe("blocked");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:blocked"]);
    expect(patchCount(await readJournal(harness))).toBe(2);
  });

  itUnix("blocks a workflow change even though the project config allows other paths", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "workflow",
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("protected-path-changed");
  });

  itUnix("blocks a secret-like addition", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "secret",
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("secret-like-file-added");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:blocked"]);
  });

  itUnix("blocks a symlink that escapes the worktree", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "symlink",
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("symlink-escape-detected");
    expect((await readWriteClaim(harness))?.state).toBe("blocked");
  });

  itUnix("blocks a change set that exceeds the diff budget", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "budget",
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("diff-budget-exceeded");
  });

  itUnix("blocks when Codex produces no change and removes the clean worktree", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "noop",
    });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result).toMatchObject({
      result: "blocked",
      reasonCode: "no-changes-produced",
      changedFileCount: 0,
      addedLines: 0,
      deletedLines: 0,
      worktreePreserved: false,
    });
    expect(worktreePaths(harness)).toEqual([]);
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:blocked"]);
  });

  itUnix("fails on a non-zero Codex exit without leaking Codex output", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "nonzero",
    });

    expect(outcome.exitCode).toBe(9);
    expect(outcome.result).toMatchObject({
      result: "failed",
      reasonCode: "codex-exited-nonzero",
      codexExitCode: 3,
      writeClaimState: "failed",
      issueStateTransition: "write-approved-to-implementing-to-failed",
      worktreePreserved: true,
    });
    expect(outcome.stdout.join("")).not.toContain("secret token");
    expect(outcome.stderr.join("")).not.toContain("secret token");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:failed"]);
  });

  itUnix("drains huge Codex stdout without killing a successful edit", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "huge-stdout-edit",
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.result).toMatchObject({
      result: "implemented",
      codexExitCode: 0,
      codexTerminationKind: "exit-zero",
      codexOutputTruncated: true,
      codexRetainedOutputBytes: 65_536,
      writeClaimState: "implemented",
      worktreePreserved: true,
    });
    const claim = await readWriteClaim(harness);
    expect(claim).toMatchObject({
      state: "implemented",
      codexOutputTruncated: true,
      codexRetainedOutputBytes: 65_536,
    });
    expect(outcome.stdout.join("")).not.toContain("secret token");
    expect(JSON.stringify(claim)).not.toContain("secret token");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:implementing"]);
  });

  itUnix("drains huge Codex stderr without killing a successful edit", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "huge-stderr-edit",
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.result).toMatchObject({
      result: "implemented",
      codexExitCode: 0,
      codexTerminationKind: "exit-zero",
      codexOutputTruncated: true,
      codexRetainedOutputBytes: 65_536,
      writeClaimState: "implemented",
    });
    const claim = await readWriteClaim(harness);
    expect(claim?.codexOutputTruncated).toBe(true);
    expect(outcome.stdout.join("")).not.toContain("secret token");
    expect(JSON.stringify(claim)).not.toContain("secret token");
  });

  itUnix("classifies Codex spawn failure without retrying or leaking output", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      runCodex: () => ({
        exitCode: null,
        terminationKind: "spawn-failed",
        elapsedMs: 12,
        timedOut: false,
        outputOverflow: false,
        spawnFailed: true,
      }),
    });

    expect(outcome.exitCode).toBe(9);
    expect(outcome.result).toMatchObject({
      result: "failed",
      reasonCode: "codex-spawn-failed",
      writeClaimState: "failed",
      codexExitCode: null,
      codexTerminationKind: "spawn-failed",
      codexElapsedMs: 12,
      issueStateTransition: "write-approved-to-implementing-to-failed",
      worktreePreserved: false,
    });
    expect((await readWriteClaim(harness))?.state).toBe("failed");
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:failed"]);
    expect(patchCount(await readJournal(harness))).toBe(2);
    expect(worktreePaths(harness)).toEqual([]);
    expect(outcome.stdout.join("")).not.toContain(ISSUE_BODY_CANARY);
  });

  itUnix("classifies Codex timeout as a technical failure without using codex-output-invalid", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      runCodex: () => ({
        exitCode: 143,
        terminationKind: "timeout",
        elapsedMs: 1_000,
        timedOut: true,
        outputOverflow: false,
        spawnFailed: false,
      }),
    });

    expect(outcome.exitCode).toBe(9);
    expect(outcome.result).toMatchObject({
      result: "failed",
      reasonCode: "codex-timeout",
      writeClaimState: "failed",
      codexExitCode: 143,
      codexTerminationKind: "timeout",
      codexElapsedMs: 1000,
      issueStateTransition: "write-approved-to-implementing-to-failed",
      worktreePreserved: false,
    });
    expect(outcome.result?.reasonCode).not.toBe("codex-output-invalid");
    const claim = await readWriteClaim(harness);
    expect(claim).toMatchObject({
      state: "failed",
      reasonCode: "codex-timeout",
      codexExitCode: 143,
      codexTerminationKind: "timeout",
      codexElapsedMs: 1000,
    });
    expect(await issueLabels(harness)).toEqual(["enhancement", "agent:failed"]);
    expect(patchCount(await readJournal(harness))).toBe(2);
    expect(worktreePaths(harness)).toEqual([]);
  });

  itUnix("preserves a dirty worktree when Codex times out after editing", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      runCodex: ({ cwd }: { cwd: string }) => {
        fsSync.appendFileSync(path.join(cwd, "src/app.ts"), "partial\\n");
        return {
          exitCode: 143,
          terminationKind: "timeout",
          elapsedMs: 1_000,
          timedOut: true,
          outputOverflow: false,
          spawnFailed: false,
        };
      },
    });

    expect(outcome.result).toMatchObject({
      result: "failed",
      reasonCode: "codex-timeout",
      worktreePreserved: true,
    });
    const worktree = worktreePaths(harness)[0] ?? "";
    expect(worktree).toBeTruthy();
    expect(git(worktree, ["status", "--porcelain"])).not.toBe("");
    expect(git(harness.repoPath, ["status", "--porcelain"])).toBe("");
  });

  itUnix("classifies Codex signal termination separately from timeout", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      codexMode: "sigterm",
    });

    expect(outcome.exitCode).toBe(9);
    expect(outcome.result).toMatchObject({
      result: "failed",
      reasonCode: "codex-terminated-by-signal",
      codexExitCode: 143,
      codexTerminationKind: "signal",
      writeClaimState: "failed",
      worktreePreserved: true,
    });
    expect((await readWriteClaim(harness))?.reasonCode).toBe("codex-terminated-by-signal");
  });

  itUnix("classifies Codex output cap separately from invalid output", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      runCodex: ({ cwd }: { cwd: string }) => {
        fsSync.appendFileSync(path.join(cwd, "src/app.ts"), "partial\\n");
        return {
          exitCode: 143,
          terminationKind: "output-overflow",
          elapsedMs: 60_000,
          timedOut: false,
          outputOverflow: true,
          spawnFailed: false,
        };
      },
    });

    expect(outcome.exitCode).toBe(9);
    expect(outcome.result).toMatchObject({
      result: "failed",
      reasonCode: "codex-output-too-large",
      codexExitCode: 143,
      codexTerminationKind: "output-overflow",
      codexElapsedMs: 60000,
      writeClaimState: "failed",
      worktreePreserved: true,
    });
    expect(outcome.result?.reasonCode).not.toBe("codex-output-invalid");
    expect(outcome.stdout.join("")).not.toContain("xxxxx");
    expect((await readWriteClaim(harness))?.reasonCode).toBe("codex-output-too-large");
  });

  itUnix("keeps codex-output-invalid only for actual invalid termination reports", async () => {
    const harness = await setUpHarness();

    const outcome = await runWriteRunner(harness, {
      env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      runCodex: () => ({
        exitCode: null,
        terminationKind: "invalid-output",
        elapsedMs: 5,
        timedOut: false,
        outputOverflow: false,
        spawnFailed: false,
      }),
    });

    expect(outcome.exitCode).toBe(9);
    expect(outcome.result).toMatchObject({
      result: "failed",
      reasonCode: "codex-output-invalid",
      codexExitCode: null,
      codexTerminationKind: "invalid-output",
      codexElapsedMs: 5,
      writeClaimState: "failed",
    });
    expect((await readWriteClaim(harness))?.reasonCode).toBe("codex-output-invalid");
  });
});

describe("write runner preflight gates", () => {
  itUnix("blocks when the write claim already exists and never touches the worktree", async () => {
    const harness = await setUpHarness();
    const claimDir = path.join(harness.stateRoot, "write-claims", "acme--widgets", `issue-${ISSUE_NUMBER}`);
    await fs.mkdir(claimDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(claimDir, "claim.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        runId: "other-run",
        pid: 999,
        createdAt: "2026-07-28T00:00:00.000Z",
        repositoryOwner: "acme",
        repositoryName: "widgets",
        issueNumber: ISSUE_NUMBER,
        state: "implementing",
      })}\n`,
      { mode: 0o600 },
    );

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(7);
    expect(outcome.result).toMatchObject({
      result: "blocked",
      reasonCode: "write-claim-conflict",
      writeClaimCreated: false,
      lockAcquired: false,
    });
    expect((await readWriteClaim(harness))?.runId).toBe("other-run");
    expect(worktreePaths(harness)).toEqual([]);
    expect(patchCount(await readJournal(harness))).toBe(0);
  });

  itUnix("blocks when the read-only analysis claim is missing", async () => {
    const harness = await setUpHarness();
    await fs.rm(path.join(harness.stateRoot, "claims"), { recursive: true, force: true });

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("read-only-analysis-missing");
    expect(await readWriteClaim(harness)).toBeNull();
  });

  itUnix("blocks when the implementation branch already exists on the remote", async () => {
    const harness = await setUpHarness({ branches: ["agent/issue-12-implementation"] });

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("branch-already-exists");
  });

  itUnix("blocks when an open pull request already exists for the implementation branch", async () => {
    const harness = await setUpHarness({ pulls: [{ number: 44 }] });

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("open-pr-already-exists");
  });

  itUnix("blocks when the viewer cannot push to the repository", async () => {
    const harness = await setUpHarness({
      permissions: { admin: false, maintain: false, push: false, triage: true, pull: true },
    });

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("insufficient-repository-permission");
  });

  itUnix("blocks a dirty source repository before creating a claim", async () => {
    const harness = await setUpHarness();
    await fs.writeFile(path.join(harness.repoPath, "src/app.ts"), "export const app = 2;\n");

    // @ts-expect-error Runtime .mjs entry point is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/write-runner/run.mjs");
    const stdout: string[] = [];
    const exitCode = await main(["--repo-key", "widgets", "--issue", String(ISSUE_NUMBER)], {
      env: { ...harness.env, AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" },
      installSignalHandlers: false,
      stdout: (line: string) => stdout.push(line),
      stderr: () => {},
      gitPreflight: () => {
        throw new Error("Git working tree is not clean");
      },
    });

    expect(exitCode).toBe(11);
    expect(JSON.parse(stdout[0] ?? "").reasonCode).toBe("repository-dirty");
    expect(await readWriteClaim(harness)).toBeNull();
  });

  itUnix("fails when the repository is missing a write lifecycle label", async () => {
    const harness = await setUpHarness({
      repoLabels: ["agent:write-approved", "agent:blocked", "agent:failed"],
    });

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.stderr.join("\n")).toContain("Write lifecycle labels are incomplete");
    expect((await readWriteClaim(harness))?.state).toBe("blocked");
    expect(await issueLabels(harness)).toEqual(["agent:write-approved", "enhancement"]);
    expect(worktreePaths(harness)).toEqual([]);
  });

  itUnix("gives up when the global lock is held by another action", async () => {
    const harness = await setUpHarness();
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireGlobalLock } = await import("../scripts/codex-runner/lock.mjs");
    const lock = acquireGlobalLock(
      { action: "issue-analysis", githubRepo: GITHUB_REPO, issueNumber: 99 },
      { env: harness.env },
    );

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(6);
    expect(await readWriteClaim(harness)).toBeNull();
    expect(worktreePaths(harness)).toEqual([]);
    expect(patchCount(await readJournal(harness))).toBe(0);
    expect(lock.release()).toBe(true);
  });

  itUnix("blocks when the issue is closed or became a pull request", async () => {
    for (const issue of [
      { number: ISSUE_NUMBER, state: "closed", labels: ["agent:write-approved"], body: "closed" },
      {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:write-approved"],
        body: "pr",
        pullRequest: true,
      },
    ]) {
      const harness = await setUpHarness({ issue });
      const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });
      expect(outcome.exitCode).toBe(11);
      expect(["issue-closed-before-run", "issue-became-pull-request"]).toContain(outcome.result?.reasonCode);
      expect(await readWriteClaim(harness)).toBeNull();
    }
  });

  itUnix("blocks an issue that carries an unknown agent label", async () => {
    const harness = await setUpHarness({
      issue: {
        number: ISSUE_NUMBER,
        state: "open",
        labels: ["agent:write-approved", "agent:experimental"],
        body: "unknown label",
      },
    });

    const outcome = await runWriteRunner(harness, { env: { AGENT_KIT_ENABLE_WORKSPACE_WRITE: "1" } });

    expect(outcome.exitCode).toBe(11);
    expect(outcome.result?.reasonCode).toBe("invalid-agent-label-state");
    expect(await readWriteClaim(harness)).toBeNull();
  });
});
