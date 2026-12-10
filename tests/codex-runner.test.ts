import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runnerScript = path.join(root, "scripts", "codex-run.mjs");
const tempDirs: string[] = [];
const itWithFakeCodex = process.platform === "win32" ? it.skip : it;
const itWithFakeGitGh = process.platform === "win32" ? it.skip : it;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-codex-run-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function makeFakeCodex(cwd: string, scriptLines: string[]): Promise<string> {
  const binDir = path.join(cwd, "bin");
  const recorder = path.join(binDir, "codex-recorder.mjs");
  const fakeCodex = path.join(binDir, "codex");
  await fs.mkdir(binDir);
  await fs.writeFile(recorder, scriptLines.join("\n"));

  if (process.platform === "win32") {
    await fs.writeFile(
      `${fakeCodex}.cmd`,
      ["@echo off", `"${process.execPath}" "${recorder}" %*`].join("\r\n"),
    );
    return binDir;
  }

  await fs.writeFile(fakeCodex, ["#!/usr/bin/env node", ...scriptLines].join("\n"), {
    mode: 0o755,
  });
  return binDir;
}

async function makeFakeBin(cwd: string, name: string, scriptLines: string[]): Promise<string> {
  const binDir = path.join(cwd, `bin-${name}`);
  const fakeBin = path.join(binDir, name);
  const recorder = path.join(binDir, `${name}-recorder.mjs`);
  await fs.mkdir(binDir);
  await fs.writeFile(recorder, scriptLines.join("\n"));
  if (process.platform === "win32") {
    await fs.writeFile(
      `${fakeBin}.cmd`,
      ["@echo off", `"${process.execPath}" "${recorder}" %*`].join("\r\n"),
    );
    return binDir;
  }
  await fs.writeFile(fakeBin, ["#!/usr/bin/env node", ...scriptLines].join("\n"), {
    mode: 0o755,
  });
  return binDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function runRunner(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [runnerScript, ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    env: { ...process.env, ...env },
  });
}

function pathEnvWith(binDir: string): NodeJS.ProcessEnv {
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  return { [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] ?? ""}` };
}

function pathEnvWithAll(binDirs: string[]): NodeJS.ProcessEnv {
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  return { [pathKey]: `${binDirs.join(path.delimiter)}${path.delimiter}${process.env[pathKey] ?? ""}` };
}

async function makeIssueRepoFixture(prefix = "issue"): Promise<{
  repo: string;
  binDirs: string[];
  codexOutput: string;
  gitOutput: string;
}> {
  const cwd = await makeTempDir(prefix);
  const repo = path.join(cwd, "repo");
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  await fs.writeFile(path.join(repo, "AGENTS.md"), "agents");
  await fs.writeFile(path.join(repo, ".agent-kit.yml"), "config");
  const codexOutput = path.join(cwd, "codex.json");
  const gitOutput = path.join(cwd, "git.jsonl");
  const gitBin = await makeFakeBin(cwd, "git", [
    "const args = process.argv.slice(2);",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "if (process.env.GIT_RECORDER_OUTPUT) fs.appendFileSync(process.env.GIT_RECORDER_OUTPUT, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');",
    "if (args.join(' ') === 'rev-parse --is-inside-work-tree') { console.log('true'); process.exit(0); }",
    "if (args.join(' ') === 'remote get-url origin') { if (process.env.FAKE_NO_ORIGIN === '1') process.exit(2); console.log(process.env.FAKE_ORIGIN_URL ?? 'https://github.com/owner/repo.git'); process.exit(0); }",
    "if (args.join(' ') === 'status --porcelain') { if (process.env.FAKE_GIT_DIRTY === '1') console.log(' M file'); process.exit(0); }",
    "if (args.join(' ') === 'branch --show-current') { console.log(process.env.FAKE_GIT_BRANCH ?? 'main'); process.exit(0); }",
    "if (args.join(' ') === 'rev-parse --abbrev-ref HEAD') { console.log(process.env.FAKE_WORKTREE_BRANCH ?? 'HEAD'); process.exit(0); }",
    "if (args.join(' ') === 'rev-parse HEAD') { console.log(process.env.FAKE_HEAD_COMMIT ?? 'abc123'); process.exit(0); }",
    "if (args.join(' ') === 'remote show origin') { console.log('  HEAD branch: main'); process.exit(0); }",
    "if (args[0] === 'rev-parse' && args[1] === '--verify') { if (process.env.FAKE_GIT_NO_ORIGIN_DEFAULT === '1') process.exit(1); console.log(process.env.FAKE_SOURCE_COMMIT ?? 'abc123'); process.exit(0); }",
    "if (args[0] === 'rev-list' && args[1] === '--left-right' && args[2] === '--count') { console.log(`${process.env.FAKE_GIT_BEHIND ?? '0'} ${process.env.FAKE_GIT_AHEAD ?? '0'}`); process.exit(0); }",
    "if (args[0] === 'worktree' && args[1] === 'add' && args[2] === '--detach') { if (process.env.FAKE_WORKTREE_ADD_FAIL === '1') process.exit(3); fs.mkdirSync(args[3], { recursive: true }); fs.writeFileSync(path.join(args[3], '.git'), 'gitdir'); fs.writeFileSync(path.join(args[3], 'AGENTS.md'), 'agents'); fs.writeFileSync(path.join(args[3], '.agent-kit.yml'), 'config'); process.exit(0); }",
    "if (args[0] === 'worktree' && args[1] === 'remove') { if (process.env.FAKE_WORKTREE_REMOVE_FAIL === '1') process.exit(4); fs.rmSync(args[2], { recursive: true, force: true }); process.exit(0); }",
    "process.stderr.write(`unexpected git ${args.join(' ')}`); process.exit(2);",
  ]);
  const ghBin = await makeFakeBin(cwd, "gh", [
    "const args = process.argv.slice(2);",
    "if (args[0] === 'api' && args[1] === 'user') { console.log('tester'); process.exit(0); }",
    "if (args[0] === 'repo' && args[1] === 'view') { console.log(JSON.stringify({ nameWithOwner: args[2], viewerPermission: process.env.FAKE_VIEWER_PERMISSION ?? 'READ' })); process.exit(0); }",
    "if (args[0] === 'issue' && args[1] === 'view') {",
    "  if (process.env.FAKE_ISSUE_MISSING === '1') process.exit(1);",
    "  console.log(JSON.stringify({ number: Number(args[2]), title: 'Issue title', body: process.env.FAKE_ISSUE_BODY ?? 'Issue body', url: 'https://github.com/owner/repo/issues/123', state: process.env.FAKE_ISSUE_STATE ?? 'OPEN' }));",
    "  process.exit(0);",
    "}",
    "process.stderr.write(`unexpected gh ${args.join(' ')}`); process.exit(2);",
  ]);
  const codexBin = await makeFakeCodex(cwd, [
    "import fs from 'node:fs';",
    "fs.writeFileSync(process.env.RECORDER_OUTPUT, JSON.stringify({ argv: process.argv.slice(2), stdin: fs.readFileSync(0, 'utf8'), cwd: process.cwd() }));",
    "process.exit(Number(process.env.FAKE_CODEX_EXIT ?? 0));",
  ]);
  return { repo, binDirs: [gitBin, ghBin, codexBin], codexOutput, gitOutput };
}

describe("codex-run.mjs", () => {
  it("denies unknown actions before launching codex", () => {
    const result = runRunner(["shell", "echo pwned"]);

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("Denied action: shell");
    expect(result.stderr).toContain("Allowed actions:");
  });

  it("rejects shell metacharacters in pass-through values", async () => {
    const cwd = await makeTempDir("cwd");
    const result = runRunner(["exec-readonly", "--cwd", cwd, "--prompt", "inspect; rm -rf /"]);

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("Unsafe value for --prompt");
  });

  it("rejects shell metacharacters in cwd", async () => {
    const cwd = await makeTempDir("cwd");
    const result = runRunner(
      ["exec-readonly", "--cwd", `${cwd}; rm -rf /`, "--prompt", "inspect repository"],
    );

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("Unsafe value for --cwd");
  });

  it("does not use shell:true", async () => {
    const source = await fs.readFile(runnerScript, "utf8");

    expect(source).not.toContain("shell: true");
    expect(source).toContain("shell: false");
  });

  itWithFakeCodex("runs the fixed readonly codex command with shell disabled", async () => {
    const cwd = await makeTempDir("cwd");
    const output = path.join(cwd, "args.json");
    const binDir = await makeFakeCodex(cwd, [
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.env.RECORDER_OUTPUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));",
    ]);

    const result = runRunner(["exec-readonly", "--cwd", cwd, "--prompt", "inspect repository"], {
      ...pathEnvWith(binDir),
      RECORDER_OUTPUT: output,
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const recorded = JSON.parse(await fs.readFile(output, "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect(recorded.cwd).toBe(await fs.realpath(cwd));
    expect(recorded.argv).toEqual([
      "exec",
      "-c",
      'approval_policy="never"',
      "--sandbox",
      "read-only",
      "--",
      "inspect repository",
    ]);
  });

  itWithFakeCodex("passes dash-prefixed prompts after an option terminator", async () => {
    const cwd = await makeTempDir("cwd");
    const output = path.join(cwd, "dash-prompt-args.json");
    const binDir = await makeFakeCodex(cwd, [
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.env.RECORDER_OUTPUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));",
    ]);

    const result = runRunner(["exec-readonly", "--cwd", cwd, "--prompt", "--help"], {
      ...pathEnvWith(binDir),
      RECORDER_OUTPUT: output,
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const recorded = JSON.parse(await fs.readFile(output, "utf8")) as {
      argv: string[];
    };
    expect(recorded.argv).toEqual([
      "exec",
      "-c",
      'approval_policy="never"',
      "--sandbox",
      "read-only",
      "--",
      "--help",
    ]);
  });

  itWithFakeCodex("propagates the codex exit code", async () => {
    const cwd = await makeTempDir("cwd");
    const binDir = await makeFakeCodex(cwd, ["process.exitCode = 42;"]);

    const result = runRunner(["exec-readonly", "--cwd", cwd, "--prompt", "inspect repository"], {
      ...pathEnvWith(binDir),
    });

    expect(result.status).toBe(42);
  });

  it("returns unavailable when codex cannot be launched", async () => {
    const cwd = await makeTempDir("cwd");

    const result = runRunner(["exec-readonly", "--cwd", cwd, "--prompt", "inspect repository"], {
      PATH: cwd,
    });

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("Failed to launch codex:");
  });

  itWithFakeCodex("does not allow NODE_ENV=test to override the codex binary", async () => {
    const cwd = await makeTempDir("cwd");
    const output = path.join(cwd, "production-args.json");
    const binDir = await makeFakeCodex(cwd, [
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.env.RECORDER_OUTPUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));",
    ]);

    const result = runRunner(["exec-readonly", "--cwd", cwd, "--prompt", "inspect repository"], {
      CODEX_RUNNER_BIN: process.execPath,
      CODEX_RUNNER_BIN_ARGS: "this-would-be-wrong",
      NODE_ENV: "test",
      ...pathEnvWith(binDir),
      RECORDER_OUTPUT: output,
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const recorded = JSON.parse(await fs.readFile(output, "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect(recorded.cwd).toBe(await fs.realpath(cwd));
    expect(recorded.argv).toEqual([
      "exec",
      "-c",
      'approval_policy="never"',
      "--sandbox",
      "read-only",
      "--",
      "inspect repository",
    ]);
  });

  it("rejects issue-readonly when AGENT_KIT_ALLOWED_REPOS is unset", async () => {
    const { repo, binDirs } = await makeIssueRepoFixture("allowlist-unset");
    const result = runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: "",
    });

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("AGENT_KIT_ALLOWED_REPOS is required");
  });

  it("rejects issue-readonly repositories outside the allowlist", async () => {
    const { repo, binDirs } = await makeIssueRepoFixture("allowlist-outside");
    const other = await makeTempDir("allowed-other");
    const result = runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: other,
    });

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("Repository is not allowlisted");
  });

  it("rejects relative repository paths and invalid issue numbers", () => {
    const result = runRunner(["issue-readonly", "--repo", "relative", "--issue", "0"], {
      AGENT_KIT_ALLOWED_REPOS: root,
    });

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("Invalid issue number");
  });

  it("rejects unknown issue-readonly options", async () => {
    const { repo } = await makeIssueRepoFixture("unknown-option");
    const result = runRunner(["issue-readonly", "--repo", repo, "--issue", "123", "--model", "x"], {
      AGENT_KIT_ALLOWED_REPOS: repo,
    });

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("Unsupported option: --model");
  });

  it("rejects duplicate issue-readonly options", async () => {
    const { repo } = await makeIssueRepoFixture("duplicate-option");
    const env = { AGENT_KIT_ALLOWED_REPOS: repo };

    expect(
      runRunner(["issue-readonly", "--repo", repo, "--repo", repo, "--issue", "123"], env).stderr,
    ).toContain("Duplicate option: --repo");
    expect(
      runRunner(["issue-readonly", "--repo", repo, "--issue", "123", "--issue", "124"], env).stderr,
    ).toContain("Duplicate option: --issue");
    expect(
      runRunner(["issue-readonly", "--repo", repo, "--issue", "123", "--dry-run", "--dry-run"], env).stderr,
    ).toContain("Duplicate option: --dry-run");
  });

  it("rejects nonexistent repositories and non-git directories", async () => {
    const dir = await makeTempDir("non-git");
    const missing = path.join(dir, "missing");
    const missingResult = runRunner(["issue-readonly", "--repo", missing, "--issue", "123"], {
      AGENT_KIT_ALLOWED_REPOS: missing,
    });
    const nonGitResult = runRunner(["issue-readonly", "--repo", dir, "--issue", "123"], {
      AGENT_KIT_ALLOWED_REPOS: dir,
    });

    expect(missingResult.status).toBe(69);
    expect(missingResult.stderr).toContain("Repository path does not exist");
    expect(nonGitResult.status).toBe(69);
    expect(nonGitResult.stderr).toContain("Git repository");
  });

  it("rejects symlink allowlist bypasses", async () => {
    const { repo, binDirs } = await makeIssueRepoFixture("symlink");
    const link = path.join(await makeTempDir("link-parent"), "repo-link");
    await fs.symlink(repo, link, "dir");
    const result = runRunner(["issue-readonly", "--repo", link, "--issue", "123"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: path.dirname(link),
    });

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("Repository is not allowlisted");
  });

  itWithFakeGitGh("rejects failing git preflight states", async () => {
    const { repo, binDirs } = await makeIssueRepoFixture("preflight");
    const env = { ...pathEnvWithAll(binDirs), AGENT_KIT_ALLOWED_REPOS: repo };

    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_GIT_DIRTY: "1" }).stderr).toContain("working tree is not clean");
    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_GIT_BRANCH: "feature" }).stderr).toContain("not on default branch");
    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_GIT_AHEAD: "1" }).stderr).toContain("ahead 1");
    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_GIT_BEHIND: "1" }).stderr).toContain("behind 1");
    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_NO_ORIGIN: "1" }).stderr).toContain("origin remote is required");
    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_GIT_NO_ORIGIN_DEFAULT: "1" }).stderr).toContain("origin/default branch does not exist");
  });

  itWithFakeGitGh("rejects non-GitHub origins and closed or missing issues", async () => {
    const { repo, binDirs } = await makeIssueRepoFixture("github");
    const env = { ...pathEnvWithAll(binDirs), AGENT_KIT_ALLOWED_REPOS: repo };

    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_ORIGIN_URL: "https://example.com/owner/repo.git" }).stderr).toContain("origin remote must be a supported GitHub URL");
    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_ISSUE_MISSING: "1" }).stderr).toContain("Issue 123 was not found");
    expect(runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], { ...env, FAKE_ISSUE_STATE: "CLOSED" }).stderr).toContain("Issue 123 is not OPEN");
  });

  itWithFakeGitGh("dry-run does not launch codex and does not log the issue body", async () => {
    const { repo, binDirs, codexOutput } = await makeIssueRepoFixture("dry-run");
    const body = "secret issue body";
    const result = runRunner(["issue-readonly", "--repo", repo, "--issue", "123", "--dry-run"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: repo,
      FAKE_ISSUE_BODY: body,
      RECORDER_OUTPUT: codexOutput,
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("dryRun=true");
    expect(result.stdout).toContain("mode=read-only");
    await expect(fs.stat(codexOutput)).rejects.toThrow();
    const logPath = result.stdout.match(/logPath=(.*)/)?.[1]?.trim();
    expect(logPath).toBeTruthy();
    const log = await fs.readFile(logPath as string, "utf8");
    expect(log).not.toContain(body);
  });

  itWithFakeCodex("generates fixed read-only args and propagates codex exit code", async () => {
    const { repo, binDirs, codexOutput } = await makeIssueRepoFixture("codex-exit");
    const result = runRunner(["issue-readonly", "--repo", repo, "--issue", "123"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: repo,
      RECORDER_OUTPUT: codexOutput,
      FAKE_CODEX_EXIT: "42",
    });

    expect(result.status).toBe(42);
    const recorded = JSON.parse(await fs.readFile(codexOutput, "utf8")) as {
      argv: string[];
      stdin: string;
    };
    expect(recorded.argv).toEqual(["exec", "-c", 'approval_policy="never"', "--sandbox", "read-only", "-"]);
    expect(recorded.stdin).toContain("Issue title");
    expect(recorded.stdin).toContain("GO / CONDITIONAL GO / NO-GO");
  });

  itWithFakeGitGh("isolated dry-run does not acquire lock, create worktree, or launch codex", async () => {
    const { repo, binDirs, codexOutput, gitOutput } = await makeIssueRepoFixture("isolated-dry-run");
    const worktreeRoot = path.join(await makeTempDir("worktrees"), "root");
    const lockRoot = path.join(await makeTempDir("locks"), "root");
    const result = runRunner(["issue-readonly-isolated", "--repo", repo, "--issue", "123", "--dry-run"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: repo,
      AGENT_KIT_WORKTREE_ROOT: worktreeRoot,
      AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot,
      RECORDER_OUTPUT: codexOutput,
      GIT_RECORDER_OUTPUT: gitOutput,
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("dryRun=true");
    expect(result.stdout).toContain("lockAvailable=true");
    expect(result.stdout).toContain("worktreePath=");
    await expect(fs.stat(codexOutput)).rejects.toThrow();
    const gitLog = await fs.readFile(gitOutput, "utf8");
    expect(gitLog).not.toContain("worktree add");
  });

  itWithFakeCodex("isolated run uses a global lock and runs codex in the issue worktree", async () => {
    const { repo, binDirs, codexOutput, gitOutput } = await makeIssueRepoFixture("isolated-run");
    const worktreeRoot = path.join(await makeTempDir("worktrees"), "root");
    const lockRoot = path.join(await makeTempDir("locks"), "root");
    const result = runRunner(["issue-readonly-isolated", "--repo", repo, "--issue", "123"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: repo,
      AGENT_KIT_WORKTREE_ROOT: worktreeRoot,
      AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot,
      RECORDER_OUTPUT: codexOutput,
      GIT_RECORDER_OUTPUT: gitOutput,
      FAKE_CODEX_EXIT: "42",
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(42);
    const recorded = JSON.parse(await fs.readFile(codexOutput, "utf8")) as { argv: string[]; stdin: string; cwd?: string };
    expect(recorded.argv).toEqual(["exec", "-c", 'approval_policy="never"', "--sandbox", "read-only", "-"]);
    expect(recorded.cwd).toContain(path.join("owner--repo", "issue-123"));
    expect(recorded.stdin).toContain("Issue title");
    const gitLog = await fs.readFile(gitOutput, "utf8");
    expect(gitLog).toContain("worktree\",\"add\",\"--detach");
    expect(gitLog).toContain("worktree\",\"remove");
  });

  itWithFakeGitGh("isolated run refuses lock conflicts before launching codex", async () => {
    const { repo, binDirs, codexOutput } = await makeIssueRepoFixture("lock-conflict");
    const worktreeRoot = path.join(await makeTempDir("worktrees"), "root");
    const lockRoot = path.join(await makeTempDir("locks"), "root");
    const lockPath = path.join(lockRoot, "locks", "codex-global.lock");
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(path.join(lockPath, "metadata.json"), JSON.stringify({ schemaVersion: 1, pid: process.pid, startedAt: "2026-07-22T00:00:00.000Z", action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 123 }));

    const result = runRunner(["issue-readonly-isolated", "--repo", repo, "--issue", "123"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: repo,
      AGENT_KIT_WORKTREE_ROOT: worktreeRoot,
      AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot,
      RECORDER_OUTPUT: codexOutput,
    });

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("Codex is already running");
    await expect(fs.stat(codexOutput)).rejects.toThrow();
  });

  itWithFakeGitGh("isolated run preserves a worktree when validation fails before codex", async () => {
    const { repo, binDirs, codexOutput } = await makeIssueRepoFixture("preserve-validation");
    const worktreeRoot = path.join(await makeTempDir("worktrees"), "root");
    const lockRoot = path.join(await makeTempDir("locks"), "root");
    const result = runRunner(["issue-readonly-isolated", "--repo", repo, "--issue", "123"], {
      ...pathEnvWithAll(binDirs),
      AGENT_KIT_ALLOWED_REPOS: repo,
      AGENT_KIT_WORKTREE_ROOT: worktreeRoot,
      AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot,
      RECORDER_OUTPUT: codexOutput,
      FAKE_HEAD_COMMIT: "different",
    });

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("Worktree HEAD does not match origin/default branch");
    await expect(fs.stat(codexOutput)).rejects.toThrow();
    const logPath = result.stderr.match(/codex-run log: (.*)/)?.[1]?.trim();
    expect(logPath).toBeTruthy();
    const log = JSON.parse(await fs.readFile(logPath as string, "utf8")) as {
      cleanupResult: string;
      preservedForInspection: boolean;
      worktreePath: string;
    };
    expect(log.cleanupResult).toBe("preserved-after-failure");
    expect(log.preservedForInspection).toBe(true);
    await expect(fs.stat(log.worktreePath)).resolves.toBeTruthy();
  });

  itWithFakeGitGh("isolated run validates worktree root", async () => {
    const { repo, binDirs } = await makeIssueRepoFixture("worktree-root");
    const env = { ...pathEnvWithAll(binDirs), AGENT_KIT_ALLOWED_REPOS: repo };

    expect(runRunner(["issue-readonly-isolated", "--repo", repo, "--issue", "123"], env).stderr).toContain("AGENT_KIT_WORKTREE_ROOT is required");
    expect(runRunner(["issue-readonly-isolated", "--repo", repo, "--issue", "123"], { ...env, AGENT_KIT_WORKTREE_ROOT: "relative" }).stderr).toContain("AGENT_KIT_WORKTREE_ROOT must be absolute");
    expect(runRunner(["issue-readonly-isolated", "--repo", repo, "--issue", "123"], { ...env, AGENT_KIT_WORKTREE_ROOT: path.join(repo, "worktrees") }).stderr).toContain("must not be inside the source repository");
  });
});
