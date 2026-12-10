import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];
const itUnix = process.platform === "win32" ? it.skip : it;

const BASE_SHA = "1111111111111111111111111111111111111111";
const COMMIT_SHA = "2222222222222222222222222222222222222222";
const SHA256_OID = "3".repeat(64);

type ExecText = (command: string, args: string[], options?: { cwd?: string; input?: string }) => string;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-write-runner-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

type ChangeEntry = { path: string; changeType: string; mode: string; size: number; contentSha256: string };
type ChangeSetInspection = {
  entries: ChangeEntry[];
  changedFileCount: number;
  addedLines: number;
  deletedLines: number;
};

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr ?? ""}`);
  }
  return result.stdout ?? "";
}

async function makeGitRepo(prefix: string, files: Record<string, string>): Promise<string> {
  const worktree = await makeTempDir(prefix);
  git(["init", "-q", "-b", "main"], worktree);
  git(["config", "user.email", "agent-kit@example.com"], worktree);
  git(["config", "user.name", "agent kit"], worktree);
  for (const [relativePath, contents] of Object.entries(files)) {
    const file = path.join(worktree, relativePath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }
  git(["add", "-A"], worktree);
  git(["commit", "-qm", "init"], worktree);
  return worktree;
}

/**
 * Wire the runner to fake `gh`/`git` output so orchestration can be exercised
 * without a network, a real Codex, or a real GitHub repository.
 */
async function makeRunnerHarness(options: { labels: string[] }): Promise<{
  stateRoot: string;
  stdout: string[];
  stderr: string[];
  calls: string[];
  deps: Record<string, unknown>;
}> {
  const slug = "kyamada1928/BookShelf";
  const repoPath = await fs.realpath(await makeTempDir("runner-repo"));
  await fs.mkdir(path.join(repoPath, ".git"), { recursive: true });
  const stateRoot = await fs.realpath(await makeTempDir("runner-state"));
  await writeJson(path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-12", "claim.json"), {
    schemaVersion: 1,
    runId: "read-only-run",
    pid: 4242,
    createdAt: "2026-07-27T00:00:00.000Z",
    state: "analyzed",
    repositoryOwner: "kyamada1928",
    repositoryName: "BookShelf",
    issueNumber: 12,
  });
  const mapFile = path.join(await makeTempDir("runner-map"), "repo-map.json");
  await writeJson(mapFile, { schemaVersion: 1, repositories: { fixture: repoPath } });

  const stdout: string[] = [];
  const stderr: string[] = [];
  const calls: string[] = [];
  const execText: ExecText = (command, args) => {
    calls.push([command, ...args].join(" "));
    const joined = args.join(" ");
    if (joined === "remote get-url origin") return `https://github.com/${slug}`;
    if (joined === "api user --jq .login") return "kyamada1928";
    if (joined.startsWith("repo view")) {
      return JSON.stringify({ nameWithOwner: slug, viewerPermission: "ADMIN" });
    }
    if (joined === `api repos/${slug}/issues/12`) {
      return JSON.stringify({
        number: 12,
        state: "open",
        labels: options.labels.map((name) => ({ name })),
        body: "Implement the thing.",
      });
    }
    if (joined === `api repos/${slug} --jq .permissions`) return JSON.stringify({ push: true, admin: true });
    if (args[0] === "for-each-ref") return "";
    if (joined.includes(`repos/${slug}/branches/`)) throw new Error("gh: Not Found (HTTP 404)");
    if (joined.includes(`repos/${slug}/pulls?`)) return "[]";
    throw new Error(`Unexpected command: ${command} ${joined}`);
  };

  return {
    stateRoot,
    stdout,
    stderr,
    calls,
    deps: {
      env: {
        NODE_ENV: "test",
        AGENT_KIT_OPENCLAW_REPO_MAP_FILE: mapFile,
        AGENT_KIT_ALLOWED_REPOS: repoPath,
        AGENT_KIT_STATE_ROOT: stateRoot,
      },
      execText,
      gitPreflight: () => ({
        originUrl: `https://github.com/${slug}`,
        currentBranch: "main",
        defaultBranch: "main",
        ahead: 0,
        behind: 0,
        sourceCommit: BASE_SHA,
      }),
      installSignalHandlers: false,
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("write runner CLI", () => {
  it("accepts only repo-key, issue, and dry-run", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { parseWriteRunnerArgs } = await import("../scripts/write-runner/cli.mjs");

    expect(parseWriteRunnerArgs(["--repo-key", "bookshelf", "--issue", "12"])).toEqual({
      repoKey: "bookshelf",
      issueNumber: 12,
      dryRun: false,
    });
    expect(parseWriteRunnerArgs(["--dry-run", "--repo-key", "bookshelf", "--issue", "7"])).toEqual({
      repoKey: "bookshelf",
      issueNumber: 7,
      dryRun: true,
    });

    expect(() => parseWriteRunnerArgs([])).toThrow("Missing required option: --repo-key");
    expect(() => parseWriteRunnerArgs(["--repo-key", "bookshelf"])).toThrow("Missing required option: --issue");
    expect(() => parseWriteRunnerArgs(["--issue", "12"])).toThrow("Missing required option: --repo-key");
    expect(() => parseWriteRunnerArgs(["--repo-key"])).toThrow("Missing value for --repo-key");
    expect(() => parseWriteRunnerArgs(["--repo-key", "bookshelf", "--issue"])).toThrow("Missing value for --issue");
    expect(() => parseWriteRunnerArgs(["bookshelf", "12"])).toThrow("Unexpected positional argument");
  });

  it("refuses options that would let a caller steer Codex", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { parseWriteRunnerArgs } = await import("../scripts/write-runner/cli.mjs");

    for (const option of ["--prompt", "--sandbox", "--model", "--branch", "--approval", "--command", "--repo"]) {
      expect(() => parseWriteRunnerArgs(["--repo-key", "bookshelf", "--issue", "12", option, "x"])).toThrow(
        `Unsupported option: ${option}`,
      );
    }
    expect(() =>
      parseWriteRunnerArgs(["--repo-key", "bookshelf", "--repo-key", "bookshelf", "--issue", "12"]),
    ).toThrow("Duplicate option: --repo-key");
    expect(() =>
      parseWriteRunnerArgs(["--repo-key", "bookshelf", "--issue", "12", "--issue", "13"]),
    ).toThrow("Duplicate option: --issue");
    expect(() =>
      parseWriteRunnerArgs(["--repo-key", "bookshelf", "--issue", "12", "--dry-run", "--dry-run"]),
    ).toThrow("Duplicate option: --dry-run");
  });

  it("rejects invalid repo keys and issue numbers", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { parseWriteRunnerArgs } = await import("../scripts/write-runner/cli.mjs");

    expect(() => parseWriteRunnerArgs(["--repo-key", "Book;Shelf", "--issue", "12"])).toThrow(
      "Invalid repository key",
    );
    expect(() => parseWriteRunnerArgs(["--repo-key", "../escape", "--issue", "12"])).toThrow(
      "Invalid repository key",
    );
    for (const issue of ["0", "-1", "1.5", "abc", "0012x", "1e3"]) {
      expect(() => parseWriteRunnerArgs(["--repo-key", "bookshelf", "--issue", issue])).toThrow(
        "Invalid issue number",
      );
    }
  });
});

describe("write claim tree", () => {
  itUnix("creates an owner-only claim in a separate tree and rejects a second claim", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { approvalContextDigest, issueBodyDigest } = await import("../scripts/write-pipeline/resume.mjs");
    const stateRoot = await makeTempDir("claim");
    const expectedDigest = approvalContextDigest({
      owner: "kyamada1928",
      name: "BookShelf",
      issueNumber: 12,
      issueBodyDigest: issueBodyDigest("Implement the thing."),
      baseCommitSha: BASE_SHA,
    });

    const created = claim.createWriteClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 12,
      runId: "run-1",
      now: new Date("2026-07-28T00:00:00.000Z"),
      issueBody: "Implement the thing.",
      baseCommitSha: BASE_SHA,
    });

    expect(created.path).toBe(path.join(stateRoot, "write-claims", "kyamada1928--BookShelf", "issue-12"));
    expect(created.metadata.state).toBe("approved");
    expect(created.metadata.approvalContextDigest).toBe(expectedDigest);
    const file = path.join(created.path, "claim.json");
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    expect(saved.approvalContextDigest).toBe(expectedDigest);
    expect(JSON.stringify(saved)).not.toContain("Implement the thing.");
    expect(JSON.stringify(saved)).not.toContain(stateRoot);
    expect(JSON.stringify(saved)).not.toContain("AGENT_KIT");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(claim.writeClaimExists({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12 })).toBe(true);
    expect(claim.writeClaimExists({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 13 })).toBe(false);

    expect(() =>
      claim.createWriteClaim({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12, runId: "run-2" }),
    ).toThrow("Issue already has a write claim");
  });

  itUnix("parses historical write claims without approval digest but does not invent one", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");
    const stateRoot = await makeTempDir("claim-historical");
    const file = path.join(stateRoot, "write-claims", "kyamada1928--BookShelf", "issue-12", "claim.json");
    await writeJson(file, {
      schemaVersion: 1,
      runId: "historical-run",
      pid: 4242,
      createdAt: "2026-07-28T00:00:00.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 12,
      state: "approved",
    });

    const historical = claim.readWriteClaim({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12 });

    expect(historical.state).toBe("approved");
    expect(Object.keys(historical)).not.toContain("approvalContextDigest");
  });

  itUnix("never reads or writes the M-10 read-only claim tree", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");
    const stateRoot = await makeTempDir("claim-isolation");
    const readOnlyClaim = path.join(stateRoot, "claims", "kyamada1928--BookShelf", "issue-12", "claim.json");
    await writeJson(readOnlyClaim, {
      schemaVersion: 1,
      runId: "read-only-run",
      pid: 4242,
      createdAt: "2026-07-27T00:00:00.000Z",
      state: "analyzed",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 12,
    });
    const before = await fs.readFile(readOnlyClaim, "utf8");

    claim.createWriteClaim({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12, runId: "run-1" });
    claim.updateWriteClaim({
      stateRoot,
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 12,
      expectedRunId: "run-1",
      expectedState: "approved",
      toState: "implementing",
    });

    expect(await fs.readFile(readOnlyClaim, "utf8")).toBe(before);
    expect(claim.writeClaimsDir(stateRoot)).not.toBe(path.join(stateRoot, "claims"));
  });

  it("enforces the state machine and the expected current state", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");
    const stateRoot = await makeTempDir("claim-states");
    const args = { stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12 };
    claim.createWriteClaim({ ...args, runId: "run-1" });

    expect(() => claim.updateWriteClaim({ ...args, expectedRunId: "other", toState: "implementing" })).toThrow(
      "Write claim runId mismatch",
    );
    expect(() =>
      claim.updateWriteClaim({ ...args, expectedRunId: "run-1", expectedState: "implementing", toState: "implemented" }),
    ).toThrow("expected state implementing but found approved");
    expect(() => claim.updateWriteClaim({ ...args, expectedRunId: "run-1", toState: "implemented" })).toThrow(
      "transition from approved to implemented is not allowed",
    );
    expect(() => claim.updateWriteClaim({ ...args, expectedRunId: "run-1", toState: "committed" })).toThrow(
      "transition from approved to committed is not allowed",
    );

    claim.updateWriteClaim({ ...args, expectedRunId: "run-1", expectedState: "approved", toState: "implementing" });
    const implemented = claim.updateWriteClaim({
      ...args,
      expectedRunId: "run-1",
      expectedState: "implementing",
      toState: "implemented",
      patch: {
        baseCommitSha: BASE_SHA,
        codexExitCode: 0,
        changeSetDigest: createHash("sha256").update("x").digest("hex"),
        changedFileCount: 1,
        addedLines: 3,
        deletedLines: 0,
      },
    });
    expect(implemented.metadata.state).toBe("implemented");
    expect(implemented.metadata.updatedAt).toBeTruthy();

    // M-11c continues from `implemented`; `pushed` and `pr-open` stay unreachable.
    expect(() => claim.updateWriteClaim({ ...args, expectedRunId: "run-1", toState: "pushed" })).toThrow(
      "transition from implemented to pushed is not allowed",
    );
    const committed = claim.updateWriteClaim({
      ...args,
      expectedRunId: "run-1",
      expectedState: "implemented",
      toState: "committed",
      patch: { branchName: "agent/issue-12-implementation", commitSha: COMMIT_SHA },
    });
    expect(committed.metadata.state).toBe("committed");
    expect(committed.metadata.commitSha).toBe(COMMIT_SHA);

    expect(() => claim.updateWriteClaim({ ...args, expectedRunId: "run-1", toState: "blocked" })).toThrow(
      "transition from committed to blocked is not allowed",
    );
  });

  it("allows implemented to stop as blocked or failed", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");
    const stateRoot = await makeTempDir("claim-implemented-stops");

    for (const toState of ["blocked", "failed"]) {
      const args = { stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: toState === "blocked" ? 21 : 22 };
      claim.createWriteClaim({ ...args, runId: "run-1" });
      claim.updateWriteClaim({ ...args, expectedRunId: "run-1", expectedState: "approved", toState: "implementing" });
      claim.updateWriteClaim({
        ...args,
        expectedRunId: "run-1",
        expectedState: "implementing",
        toState: "implemented",
        patch: {
          baseCommitSha: BASE_SHA,
          codexExitCode: 0,
          changeSetDigest: createHash("sha256").update("x").digest("hex"),
          changedFileCount: 1,
          addedLines: 1,
          deletedLines: 0,
        },
      });
      const stopped = claim.updateWriteClaim({
        ...args,
        expectedRunId: "run-1",
        expectedState: "implemented",
        toState,
        patch: { reasonCode: "preserved-worktree-drift" },
      });
      expect(stopped.metadata.state).toBe(toState);
    }
  });

  it("accepts M-11c branch and commit fields only for a committed claim", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");

    const handoff = {
      schemaVersion: 1,
      runId: "run-1",
      pid: 10,
      createdAt: "2026-07-28T00:00:00.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 12,
      baseCommitSha: BASE_SHA,
      codexExitCode: 0,
      changeSetDigest: createHash("sha256").update("x").digest("hex"),
    };
    const committed = {
      ...handoff,
      state: "committed",
      branchName: "agent/issue-12-implementation",
      commitSha: COMMIT_SHA,
    };

    expect(claim.assertWriteClaimMetadata(committed)).toBeTruthy();
    expect(() => claim.assertWriteClaimMetadata({ ...committed, branchName: "agent/issue-13-implementation" })).toThrow(
      "branchName must be the fixed implementation branch",
    );
    expect(() => claim.assertWriteClaimMetadata({ ...committed, branchName: undefined })).toThrow(
      "branchName must be the fixed implementation branch",
    );
    expect(() => claim.assertWriteClaimMetadata({ ...committed, commitSha: undefined })).toThrow(
      "commitSha is required when state=committed",
    );
    expect(() => claim.assertWriteClaimMetadata({ ...committed, commitSha: "not-a-sha" })).toThrow(
      "commitSha must be a 40 or 64 character hex SHA",
    );
    // SHA-256 object format repositories are accepted at the handoff boundary.
    expect(
      claim.assertWriteClaimMetadata({ ...committed, baseCommitSha: SHA256_OID, commitSha: SHA256_OID }),
    ).toBeTruthy();
  });

  it("validates M-11d fields, rejects absolute paths, and requires handoff metadata", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");

    const valid = {
      schemaVersion: 1,
      runId: "run-1",
      pid: 10,
      createdAt: "2026-07-28T00:00:00.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 12,
      state: "approved",
    };
    expect(claim.assertWriteClaimMetadata(valid)).toBeTruthy();

    for (const field of ["worktreePath", "repositoryPath"]) {
      expect(() => claim.assertWriteClaimMetadata({ ...valid, [field]: "value" })).toThrow(
        `Unknown write claim metadata field: ${field}`,
      );
    }
    expect(() => claim.assertWriteClaimMetadata({ ...valid, pullRequestNumber: "value" })).toThrow(
      "Write claim pullRequestNumber must be a positive integer",
    );
    expect(() => claim.assertWriteClaimMetadata({ ...valid, state: "pr-open", pullRequestNumber: 99 })).toThrow(
      "baseCommitSha is required when state=pr-open",
    );
    expect(() => claim.assertWriteClaimMetadata({ ...valid, state: "implemented" })).toThrow(
      "baseCommitSha is required when state=implemented",
    );
    expect(() =>
      claim.assertWriteClaimMetadata({
        ...valid,
        state: "implemented",
        baseCommitSha: BASE_SHA,
        changeSetDigest: createHash("sha256").update("x").digest("hex"),
        changedFileCount: 1,
        codexExitCode: 1,
      }),
    ).toThrow("codexExitCode must be 0 when state=implemented");
    expect(() => claim.assertWriteClaimMetadata({ ...valid, baseCommitSha: "/abs/path" })).toThrow(
      "baseCommitSha must be a 40 or 64 character hex SHA",
    );
    expect(() => claim.assertWriteClaimMetadata({ ...valid, reasonCode: null })).toThrow("must not be null");
  });

  it("rejects traversal in the repository slug and issue number", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const claim = await import("../scripts/write-runner/claim.mjs");
    const stateRoot = await makeTempDir("claim-traversal");

    expect(() => claim.writeClaimPath(stateRoot, "..", "BookShelf", 12)).toThrow();
    expect(() => claim.writeClaimPath(stateRoot, "owner", "repo", 0)).toThrow(
      "Issue number must be a positive integer",
    );
    expect(() =>
      claim.createWriteClaim({ stateRoot, githubRepo: "kyamada1928/../etc", issueNumber: 12 }),
    ).toThrow();
  });
});

describe("global execution lock", () => {
  itUnix("uses the issue-workspace-write action and blocks a concurrent holder", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { LOCK_ACTION } = await import("../scripts/write-runner/constants.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireGlobalLock, lockPath } = await import("../scripts/codex-runner/lock.mjs");
    const lockRoot = await makeTempDir("lock");
    const env = { AGENT_KIT_LOCK_ROOT_FOR_TEST: lockRoot };

    expect(LOCK_ACTION).toBe("issue-workspace-write");
    const lock = acquireGlobalLock({ action: LOCK_ACTION, githubRepo: "owner/repo", issueNumber: 12 }, { env });
    expect(lockPath(env)).toContain(path.join("locks", "codex-global.lock"));
    const metadata = JSON.parse(await fs.readFile(path.join(lock.path, "metadata.json"), "utf8")) as {
      action: string;
    };
    expect(metadata.action).toBe("issue-workspace-write");
    expect(() =>
      acquireGlobalLock({ action: LOCK_ACTION, githubRepo: "owner/repo", issueNumber: 13 }, { env }),
    ).toThrow("already running under the global agent-kit lock");
    expect(lock.release()).toBe(true);
  });
});

describe("protected paths", () => {
  it("matches the hard-coded denylist including case-insensitive token and secret", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const protectedPaths = await import("../scripts/write-runner/protected-paths.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { HARD_CODED_PROTECTED_PATHS } = await import("../scripts/write-runner/constants.mjs");

    const denied = [
      ".git/config",
      ".github/workflows/agent.yml",
      ".env",
      ".env.local",
      "certs/server.pem",
      "keys/deploy.key",
      "src/TOKEN.ts",
      "src/my-Secret-store.ts",
      "config/auth.json",
      "AGENTS.md",
      ".agent-kit.yml",
    ];
    for (const candidate of denied) {
      expect(
        protectedPaths.findProtectedPathViolations([candidate], HARD_CODED_PROTECTED_PATHS),
        candidate,
      ).toEqual([candidate]);
    }

    const allowed = ["src/index.ts", "docs/notes.md", "environments/readme.md", "src/tokenizer/../safe.ts"];
    for (const candidate of allowed) {
      expect(
        protectedPaths.findProtectedPathViolations([candidate], HARD_CODED_PROTECTED_PATHS),
        candidate,
      ).toEqual([]);
    }
  });

  it("normalizes to POSIX form and rejects escapes and absolute paths", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const protectedPaths = await import("../scripts/write-runner/protected-paths.mjs");
    const { normalizeRepoRelativePath, matchesProtectedPattern } = protectedPaths;

    expect(normalizeRepoRelativePath("src/./a//b.ts")).toBe("src/a/b.ts");
    expect(normalizeRepoRelativePath("src/nested/../a.ts")).toBe("src/a.ts");
    expect(() => normalizeRepoRelativePath("/etc/passwd")).toThrow("must be repository-relative");
    expect(() => normalizeRepoRelativePath("../outside.ts")).toThrow("escaped the repository");
    expect(() => normalizeRepoRelativePath("src/../../outside.ts")).toThrow("escaped the repository");
    expect(() => normalizeRepoRelativePath("")).toThrow("non-empty string");
    expect(matchesProtectedPattern("nested/.env", ".env")).toBe(false);
    expect(matchesProtectedPattern("nested/deep/x.pem", "**/*.pem")).toBe(true);
  });

  it("adds project protectedPaths without letting them disable the hard-coded list", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const protectedPaths = await import("../scripts/write-runner/protected-paths.mjs");
    const worktree = await makeTempDir("protected-config");
    await fs.writeFile(
      path.join(worktree, ".agent-kit.yml"),
      [
        "schemaVersion: 1",
        "permissions:",
        "  writablePaths:",
        "    - src/**",
        "  protectedPaths:",
        "    - build/**",
        "    - '**/Secrets.xcconfig'",
        "",
      ].join("\n"),
    );

    const resolved = protectedPaths.resolveProtectedPaths(worktree) as string[];
    expect(resolved).toContain(".git/**");
    expect(resolved).toContain("AGENTS.md");
    expect(resolved).toContain("build/**");
    expect(resolved).toContain("**/Secrets.xcconfig");
    expect(protectedPaths.findProtectedPathViolations(["build/app.js"], resolved)).toEqual(["build/app.js"]);
    expect(protectedPaths.findProtectedPathViolations(["App/Secrets.xcconfig"], resolved)).toEqual([
      "App/Secrets.xcconfig",
    ]);
    expect(protectedPaths.findProtectedPathViolations(["src/main.ts"], resolved)).toEqual([]);
  });

  it("treats malformed protectedPaths config as invalid instead of empty", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const protectedPaths = await import("../scripts/write-runner/protected-paths.mjs");

    expect(protectedPaths.parseProtectedPathsFromYaml("schemaVersion: 1\n")).toEqual([]);
    expect(() => protectedPaths.parseProtectedPathsFromYaml("permissions:\n  protectedPaths: nope\n")).toThrow(
      "protectedPaths must be a list",
    );
    expect(() => protectedPaths.parseProtectedPathsFromYaml("permissions: 5\n")).toThrow(
      "permissions must be a mapping",
    );
    expect(() => protectedPaths.parseProtectedPathsFromYaml("permissions:\n  protectedPaths:\n    - 5\n")).toThrow(
      "entries must be non-empty strings",
    );
    expect(() =>
      protectedPaths.parseProtectedPathsFromYaml("permissions:\n  protectedPaths:\n    - /etc/passwd\n"),
    ).toThrow("must be relative");
    expect(() => protectedPaths.parseProtectedPathsFromYaml("permissions:\n\tprotectedPaths: []\n")).toThrow(
      "not valid YAML",
    );
  });

  it("blocks secret-like file additions that no denylist pattern covers", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { findSecretLikeAdditions } = await import("../scripts/write-runner/protected-paths.mjs");

    expect(
      findSecretLikeAdditions([
        "config/credentials.json",
        "ios/profile.mobileprovision",
        "keys/id_ed25519",
        ".npmrc",
        "src/app.ts",
      ]),
    ).toEqual([".npmrc", "config/credentials.json", "ios/profile.mobileprovision", "keys/id_ed25519"]);
    expect(findSecretLikeAdditions(["src/app.ts"])).toEqual([]);
  });

  itUnix("rejects a symlinked project config", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { loadProjectProtectedPaths } = await import("../scripts/write-runner/protected-paths.mjs");
    const worktree = await makeTempDir("protected-symlink");
    await fs.writeFile(path.join(worktree, "real.yml"), "permissions:\n  protectedPaths: []\n");
    await fs.symlink(path.join(worktree, "real.yml"), path.join(worktree, ".agent-kit.yml"));

    expect(() => loadProjectProtectedPaths(worktree)).toThrow("must not be a symlink");
  });
});

describe("symlink preflight", () => {
  itUnix("accepts inside links and rejects absolute, escaping, looping, and broken links", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { scanWorktreeSymlinks } = await import("../scripts/write-runner/symlink.mjs");
    const base = await makeTempDir("symlink");
    const worktree = path.join(base, "worktree");
    await fs.mkdir(path.join(worktree, "src"), { recursive: true });
    await fs.writeFile(path.join(worktree, "src", "real.ts"), "export const a = 1;\n");
    await fs.symlink("real.ts", path.join(worktree, "src", "inside.ts"));

    const clean = scanWorktreeSymlinks(worktree) as {
      ok: boolean;
      reasonCode: string | null;
      symlinkCount: number;
      violations: { path: string; kind: string }[];
    };
    expect(clean.ok).toBe(true);
    expect(clean.reasonCode).toBe(null);
    expect(clean.symlinkCount).toBe(1);

    await fs.writeFile(path.join(base, "outside.txt"), "secret\n");
    await fs.symlink("/etc/passwd", path.join(worktree, "absolute.txt"));
    await fs.symlink(path.join("..", "outside.txt"), path.join(worktree, "escape.txt"));
    await fs.symlink("loop-a", path.join(worktree, "loop-b"));
    await fs.symlink("loop-b", path.join(worktree, "loop-a"));
    await fs.symlink("missing.txt", path.join(worktree, "src", "broken.txt"));

    const dirty = scanWorktreeSymlinks(worktree) as {
      ok: boolean;
      reasonCode: string | null;
      violations: { path: string; kind: string }[];
    };
    expect(dirty.ok).toBe(false);
    expect(dirty.reasonCode).toBe("symlink-escape-detected");
    const byPath = new Map(dirty.violations.map((violation) => [violation.path, violation.kind]));
    expect(byPath.get("absolute.txt")).toBe("absolute-target");
    expect(byPath.get("escape.txt")).toBe("outside-worktree");
    expect(byPath.get("loop-a")).toBe("loop");
    expect(byPath.get("loop-b")).toBe("loop");
    expect(byPath.get("src/broken.txt")).toBe("broken");
    expect(dirty.violations.every((violation) => !violation.path.startsWith("/"))).toBe(true);
  });

  itUnix("finds links in nested directories and ignores the worktree git pointer", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { scanWorktreeSymlinks } = await import("../scripts/write-runner/symlink.mjs");
    const base = await makeTempDir("symlink-nested");
    const worktree = path.join(base, "worktree");
    await fs.mkdir(path.join(worktree, "a", "b", "c"), { recursive: true });
    await fs.mkdir(path.join(worktree, ".git"), { recursive: true });
    await fs.symlink("/tmp", path.join(worktree, ".git", "ignored"));
    await fs.symlink("/etc", path.join(worktree, "a", "b", "c", "deep"));

    const result = scanWorktreeSymlinks(worktree) as {
      ok: boolean;
      violations: { path: string; kind: string }[];
    };
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([{ path: "a/b/c/deep", kind: "absolute-target" }]);
  });
});

describe("change set inspection", () => {
  it("serializes the change set as sorted UTF-8 JSONL and hashes it with SHA-256", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const digest = await import("../scripts/write-runner/digest.mjs");
    const { serializeChangeSet, computeChangeSetDigest, compareUtf8 } = digest;

    const entries = [
      { path: "z.txt", changeType: "modified", mode: "100644", size: 4, contentSha256: "b".repeat(64) },
      { path: "日本語.txt", changeType: "added", mode: "100644", size: 9, contentSha256: "c".repeat(64) },
      { path: "a.txt", changeType: "deleted", mode: "000000", size: 0, contentSha256: "DELETED" },
    ];

    const serialized = serializeChangeSet(entries) as string;
    expect(serialized).toBe(
      [
        '{"path":"a.txt","changeType":"deleted","mode":"000000","size":0,"contentSha256":"DELETED"}',
        `{"path":"z.txt","changeType":"modified","mode":"100644","size":4,"contentSha256":"${"b".repeat(64)}"}`,
        `{"path":"日本語.txt","changeType":"added","mode":"100644","size":9,"contentSha256":"${"c".repeat(64)}"}`,
        "",
      ].join("\n"),
    );
    expect(serialized).not.toContain("mtime");
    expect(computeChangeSetDigest(entries)).toBe(
      createHash("sha256").update(Buffer.from(serialized, "utf8")).digest("hex"),
    );
    expect(computeChangeSetDigest([...entries].reverse())).toBe(computeChangeSetDigest(entries));
    expect(compareUtf8("z.txt", "日本語.txt")).toBeLessThan(0);
    expect(() =>
      serializeChangeSet([
        { path: "a.txt", changeType: "added", mode: "100644", size: 1, contentSha256: "d".repeat(64) },
        { path: "a.txt", changeType: "modified", mode: "100644", size: 1, contentSha256: "e".repeat(64) },
      ]),
    ).toThrow("duplicate paths");
  });

  itUnix("collects tracked edits, deletions, renames, and untracked additions from a real worktree", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
    const worktree = await makeGitRepo("inspect", {
      "keep.txt": "one\ntwo\nthree\n",
      "remove.txt": "gone1\ngone2\n",
      "rename-me.txt": "same\n",
      "src/app.ts": "export const a = 1;\n",
    });

    // An unstaged edit is reported as " M path" by porcelain, which is exactly
    // the record whose leading space a trimming exec would eat.
    await fs.writeFile(path.join(worktree, "keep.txt"), "one\ntwo\nthree\nfour\n");
    await fs.rm(path.join(worktree, "remove.txt"));
    await fs.rename(path.join(worktree, "rename-me.txt"), path.join(worktree, "renamed.txt"));
    await fs.writeFile(path.join(worktree, "src/new.ts"), "export const b = 2;\nexport const c = 3;\n");
    await fs.mkdir(path.join(worktree, "empty-dir"));

    const inspection = inspectWorkspaceChanges({ worktreePath: worktree }) as ChangeSetInspection;
    const byPath = new Map(inspection.entries.map((entry) => [entry.path, entry]));

    expect(inspection.changedFileCount).toBe(5);
    expect(byPath.get("keep.txt")?.changeType).toBe("modified");
    expect(byPath.get("src/new.ts")?.changeType).toBe("added");
    expect(byPath.get("renamed.txt")?.changeType).toBe("added");
    expect(byPath.get("rename-me.txt")).toMatchObject({ changeType: "deleted", mode: "000000", size: 0 });
    expect(byPath.get("remove.txt")).toMatchObject({ contentSha256: "DELETED", size: 0 });
    expect(inspection.addedLines).toBe(4);
    expect(inspection.deletedLines).toBe(3);
    expect(inspection.entries.every((entry) => !path.isAbsolute(entry.path))).toBe(true);
  });

  itUnix("records executable and symlink modes and reports a clean worktree as no changes", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
    const worktree = await makeGitRepo("modes", { "plain.txt": "one\ntwo\n" });

    expect(inspectWorkspaceChanges({ worktreePath: worktree })).toMatchObject({
      changedFileCount: 0,
      addedLines: 0,
      deletedLines: 0,
    });

    await fs.writeFile(path.join(worktree, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.symlink("plain.txt", path.join(worktree, "link.txt"));

    const inspection = inspectWorkspaceChanges({ worktreePath: worktree }) as ChangeSetInspection;
    const byPath = new Map(inspection.entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("run.sh")?.mode).toBe("100755");
    expect(fsSync.statSync(path.join(worktree, "run.sh")).mode & 0o111).not.toBe(0);
    expect(byPath.get("link.txt")).toMatchObject({
      mode: "120000",
      size: "plain.txt".length,
      contentSha256: createHash("sha256").update("plain.txt").digest("hex"),
    });
  });

  itUnix("refuses protected paths, secret-like additions, embedded repositories, and symlink escapes", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
    const worktree = await makeGitRepo("refuse", { "src/app.ts": "export const a = 1;\n" });
    const expectReason = (reasonCode: string): void => {
      let thrown: { reasonCode?: string } | undefined;
      try {
        inspectWorkspaceChanges({ worktreePath: worktree, projectProtectedPaths: ["build/**"] });
      } catch (error) {
        thrown = error as { reasonCode?: string };
      }
      expect(thrown?.reasonCode).toBe(reasonCode);
    };

    await fs.mkdir(path.join(worktree, ".github/workflows"), { recursive: true });
    await fs.writeFile(path.join(worktree, ".github/workflows/evil.yml"), "on: push\n");
    expectReason("protected-path-changed");
    await fs.rm(path.join(worktree, ".github"), { recursive: true });

    await fs.mkdir(path.join(worktree, "build"), { recursive: true });
    await fs.writeFile(path.join(worktree, "build/out.js"), "x\n");
    expectReason("protected-path-changed");
    await fs.rm(path.join(worktree, "build"), { recursive: true });

    await fs.writeFile(path.join(worktree, "id_rsa"), "key\n");
    expectReason("secret-like-file-added");
    await fs.rm(path.join(worktree, "id_rsa"));

    await fs.mkdir(path.join(worktree, "vendor"));
    git(["init", "-q"], path.join(worktree, "vendor"));
    await fs.writeFile(path.join(worktree, "vendor/f.txt"), "x\n");
    expectReason("submodule-change-detected");
    await fs.rm(path.join(worktree, "vendor"), { recursive: true });

    await fs.symlink("../outside.txt", path.join(worktree, "escape.ts"));
    expectReason("symlink-escape-detected");
  });

  itUnix("ignores trusted generated Python verification env contents while inspecting source changes", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
    const worktree = await makeGitRepo("generated-venv-diff", {
      ".agent-kit.yml": [
        "verificationEnvironment:",
        "  python:",
        "    type: venv",
        "    requirements: requirements-dev.txt",
        "verificationCommands:",
        "  - id: verify",
        "    argv:",
        "      - ./verify.sh",
        "",
      ].join("\n"),
      "requirements-dev.txt": "pytest>=8,<9\n",
      "README.md": "before\n",
    });

    await fs.writeFile(path.join(worktree, "README.md"), "before\nafter\n");
    await fs.mkdir(path.join(worktree, ".venv", "bin"), { recursive: true });
    await fs.symlink("/usr/bin/python3", path.join(worktree, ".venv", "bin", "python"));
    await fs.writeFile(path.join(worktree, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");

    const inspection = inspectWorkspaceChanges({ worktreePath: worktree }) as ChangeSetInspection;

    expect(inspection).toMatchObject({ changedFileCount: 1, addedLines: 1, deletedLines: 0 });
    expect(inspection.entries.map((entry) => entry.path)).toEqual(["README.md"]);
  });

  itUnix("does not let generated path policy exempt venv root or source symlink escapes", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
    const worktree = await makeGitRepo("generated-venv-symlink-refuse", {
      ".agent-kit.yml": [
        "permissions:",
        "  protectedPaths:",
        "    - src/**",
        "verificationEnvironment:",
        "  python:",
        "    type: venv",
        "    requirements: requirements-dev.txt",
        "verificationCommands:",
        "  - id: verify",
        "    argv:",
        "      - ./verify.sh",
        "",
      ].join("\n"),
      "requirements-dev.txt": "pytest>=8,<9\n",
    });

    await fs.symlink("/tmp", path.join(worktree, ".venv"));
    expect(() => inspectWorkspaceChanges({ worktreePath: worktree })).toThrow(
      expect.objectContaining({ reasonCode: "symlink-escape-detected" }),
    );
    await fs.rm(path.join(worktree, ".venv"));

    await fs.mkdir(path.join(worktree, "src"), { recursive: true });
    await fs.symlink("/tmp", path.join(worktree, "src", "escape.py"));
    expect(() => inspectWorkspaceChanges({ worktreePath: worktree, projectProtectedPaths: ["src/**"] })).toThrow(
      expect.objectContaining({ reasonCode: "protected-path-changed" }),
    );
  });

  itUnix("does not exempt malicious .venv lookalikes without Python generated-environment policy", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
    const worktree = await makeGitRepo("generated-venv-lookalike", {
      ".agent-kit.yml": [
        "project:",
        "  type: nodejs",
        "permissions:",
        "  protectedPaths:",
        "    - .venv/**",
        "verificationCommands:",
        "  - id: verify",
        "    argv:",
        "      - npm",
        "      - test",
        "",
      ].join("\n"),
      "README.md": "before\n",
    });

    await fs.writeFile(path.join(worktree, "README.md"), "before\nafter\n");
    await fs.mkdir(path.join(worktree, ".venv", "bin"), { recursive: true });
    await fs.symlink("/usr/bin/python3", path.join(worktree, ".venv", "bin", "python"));

    expect(() => inspectWorkspaceChanges({ worktreePath: worktree, projectProtectedPaths: [".venv/**"] })).toThrow(
      expect.objectContaining({ reasonCode: "protected-path-changed" }),
    );
  });

  itUnix("applies the PoC diff budget", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { inspectWorkspaceChanges } = await import("../scripts/write-runner/diff.mjs");
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { DIFF_BUDGET } = await import("../scripts/write-runner/constants.mjs");

    expect(DIFF_BUDGET).toEqual({
      maxChangedFiles: 20,
      maxAddedLines: 1000,
      maxDeletedLines: 1000,
      maxFileBytes: 1_048_576,
    });

    const worktree = await makeGitRepo("budget", { "a.txt": "one\n" });
    await fs.writeFile(path.join(worktree, "b.txt"), "one\ntwo\n");
    await fs.writeFile(path.join(worktree, "c.txt"), "three\n");

    expect(inspectWorkspaceChanges({ worktreePath: worktree, budget: DIFF_BUDGET })).toMatchObject({
      changedFileCount: 2,
      addedLines: 3,
    });

    for (const budget of [
      { ...DIFF_BUDGET, maxChangedFiles: 1 },
      { ...DIFF_BUDGET, maxAddedLines: 2 },
      { ...DIFF_BUDGET, maxFileBytes: 4 },
    ]) {
      let thrown: { reasonCode?: string } | undefined;
      try {
        inspectWorkspaceChanges({ worktreePath: worktree, budget });
      } catch (error) {
        thrown = error as { reasonCode?: string };
      }
      expect(thrown?.reasonCode).toBe("diff-budget-exceeded");
    }
  });
});

describe("write runner orchestration", () => {
  itUnix("reports an eligible issue on a dry run without touching local or GitHub state", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/write-runner/run.mjs");
    const harness = await makeRunnerHarness({ labels: ["agent:write-approved"] });

    const exitCode = await main(["--repo-key", "fixture", "--issue", "12", "--dry-run"], harness.deps);

    expect(harness.stdout).toHaveLength(1);
    const result = JSON.parse(harness.stdout[0] ?? "{}") as Record<string, unknown>;
    expect(result).toMatchObject({
      schemaVersion: 1,
      repoKey: "fixture",
      issueNumber: 12,
      dryRun: true,
      eligible: true,
      result: "dry-run",
      reasonCode: null,
      lockAcquired: false,
      writeClaimCreated: false,
      issueStateTransition: "none",
    });
    expect(exitCode).toBe(0);
    expect(fsSync.existsSync(path.join(harness.stateRoot, "write-claims"))).toBe(false);
    expect(harness.calls.some((call) => call.includes("--method"))).toBe(false);
  });

  itUnix("blocks a dry run when the issue is not exactly write-approved", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/write-runner/run.mjs");
    const harness = await makeRunnerHarness({ labels: ["agent:analyzed"] });

    const exitCode = await main(["--repo-key", "fixture", "--issue", "12", "--dry-run"], harness.deps);
    const result = JSON.parse(harness.stdout[0] ?? "{}") as Record<string, unknown>;

    expect(result).toMatchObject({ eligible: false, reasonCode: "write-approval-missing" });
    expect(exitCode).toBe(11);
  });

  itUnix("refuses to run without the workspace-write kill switch", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { main } = await import("../scripts/write-runner/run.mjs");
    const harness = await makeRunnerHarness({ labels: ["agent:write-approved"] });

    const exitCode = await main(["--repo-key", "fixture", "--issue", "12"], harness.deps);

    expect(exitCode).toBe(3);
    expect(harness.stderr.join("\n")).toContain("AGENT_KIT_ENABLE_WORKSPACE_WRITE");
    expect(JSON.parse(harness.stdout[0] ?? "{}")).toMatchObject({
      result: "disabled",
      reasonCode: "workspace-write-disabled",
      lockAcquired: false,
      writeClaimCreated: false,
      issueStateTransition: "none",
    });
    expect(fsSync.existsSync(path.join(harness.stateRoot, "write-claims"))).toBe(false);
  });

  it("rejects unusable argv from the published entry point", () => {
    const result = spawnSync(process.execPath, [path.join(root, "scripts", "write-runner.mjs"), "--repo-key"], {
      encoding: "utf8",
    });

    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Missing value for --repo-key");
  });
});

  it("accepts merged as a terminal write claim with bounded merge evidence", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const claim = await import("../scripts/write-runner/claim.mjs");
    const valid = {
      schemaVersion: 1,
      runId: "wr",
      pid: 1,
      createdAt: "2026-07-29T00:00:00.000Z",
      updatedAt: "2026-07-29T00:02:00.000Z",
      repositoryOwner: "kyamada1928",
      repositoryName: "BookShelf",
      issueNumber: 15,
      state: "merged",
      baseCommitSha: "1".repeat(40),
      codexExitCode: 0,
      changeSetDigest: "a".repeat(64),
      branchName: "agent/issue-15-implementation",
      commitSha: "2".repeat(40),
      pullRequestNumber: 20,
      mergedCommitSha: "3".repeat(40),
      mergedAt: "2026-07-29T00:02:00.000Z",
      expectedReviewedHeadSha: "2".repeat(40),
      mergeMethod: "merge",
      cleanupStatus: "pending",
    };
    expect(claim.assertWriteClaimMetadata(valid).state).toBe("merged");
    expect(() => claim.assertWriteClaimMetadata({ ...valid, mergedCommitSha: undefined })).toThrow(
      "mergedCommitSha is required when state=merged",
    );
  });
