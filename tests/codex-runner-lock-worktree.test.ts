import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-m8-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("M-8 lock module", () => {
  it("acquires atomically, writes metadata, rejects a second lock, and releases only its own lock", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireGlobalLock, lockPath } = await import("../scripts/codex-runner/lock.mjs");
    const root = await makeTempDir("lock");
    const env = { AGENT_KIT_LOCK_ROOT_FOR_TEST: root };

    const lock = acquireGlobalLock({ action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }, { env });
    const metadata = JSON.parse(await fs.readFile(path.join(lock.path, "metadata.json"), "utf8")) as { githubRepo: string };
    expect(metadata.githubRepo).toBe("owner/repo");
    expect(() => acquireGlobalLock({ action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 2 }, { env })).toThrow("Codex is already running");

    await fs.writeFile(path.join(lock.path, "metadata.json"), JSON.stringify({ ...lock.metadata, pid: lock.metadata.pid + 1 }));
    expect(lock.release()).toBe(false);
    await fs.writeFile(path.join(lock.path, "metadata.json"), JSON.stringify(lock.metadata));
    expect(lock.release()).toBe(true);
    await expect(fs.stat(lockPath(env))).rejects.toThrow();
  });

  it("recovers only dead locks older than 15 minutes when explicitly requested", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireGlobalLock, lockPath } = await import("../scripts/codex-runner/lock.mjs");
    const root = await makeTempDir("stale");
    const env = { AGENT_KIT_LOCK_ROOT_FOR_TEST: root };
    const dir = lockPath(env);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "metadata.json"),
      JSON.stringify({ schemaVersion: 1, pid: 99999999, startedAt: "2026-07-22T00:00:00.000Z", action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }),
    );

    expect(() => acquireGlobalLock({ action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }, { env })).toThrow("Codex is already running");
    const lock = acquireGlobalLock(
      { action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 },
      { env, recoverStale: true, now: new Date("2026-07-22T00:16:00.000Z") },
    );
    expect(lock.staleLockRecovered).toBe(true);
    expect(lock.release()).toBe(true);
  });

  it("refuses active, young, and corrupt stale lock recovery", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { acquireGlobalLock, lockPath } = await import("../scripts/codex-runner/lock.mjs");
    const root = await makeTempDir("stale-refuse");
    const env = { AGENT_KIT_LOCK_ROOT_FOR_TEST: root };
    const dir = lockPath(env);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "metadata.json"), JSON.stringify({ schemaVersion: 1, pid: process.pid, startedAt: "2026-07-22T00:00:00.000Z", action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }));
    expect(() => acquireGlobalLock({ action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }, { env, recoverStale: true, now: new Date("2026-07-22T00:16:00.000Z") })).toThrow("owner PID is still active");
    await fs.writeFile(path.join(dir, "metadata.json"), JSON.stringify({ schemaVersion: 1, pid: 99999999, startedAt: "2026-07-22T00:14:00.000Z", action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }));
    expect(() => acquireGlobalLock({ action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }, { env, recoverStale: true, now: new Date("2026-07-22T00:16:00.000Z") })).toThrow("younger than 15 minutes");
    await fs.writeFile(path.join(dir, "metadata.json"), "{");
    expect(() => acquireGlobalLock({ action: "issue-readonly-isolated", githubRepo: "owner/repo", issueNumber: 1 }, { env, recoverStale: true })).toThrow("metadata is unreadable");
  });
});

describe("M-8 worktree module", () => {
  it("validates root configuration and prevents repository containment and symlink roots", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { validateWorktreeRoot } = await import("../scripts/codex-runner/worktree.mjs");
    const base = await makeTempDir("root");
    const repo = path.join(base, "repo");
    await fs.mkdir(repo);
    const outside = path.join(base, "outside");
    expect(() => validateWorktreeRoot({}, repo, repo)).toThrow("AGENT_KIT_WORKTREE_ROOT is required");
    expect(() => validateWorktreeRoot({ AGENT_KIT_WORKTREE_ROOT: "relative" }, repo, repo)).toThrow("must be absolute");
    expect(() => validateWorktreeRoot({ AGENT_KIT_WORKTREE_ROOT: path.join(repo, "wt") }, repo, repo)).toThrow("must not be inside the source repository");
    const link = path.join(base, "link");
    await fs.symlink(outside, link, "dir");
    expect(() => validateWorktreeRoot({ AGENT_KIT_WORKTREE_ROOT: link }, repo, repo)).toThrow("must not be a symlink");
    expect(validateWorktreeRoot({ AGENT_KIT_WORKTREE_ROOT: outside }, repo, repo)).toBe(await fs.realpath(outside));
  });

  it("generates issue and run scoped paths without traversal", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { plannedWorktreePath } = await import("../scripts/codex-runner/worktree.mjs");
    const root = await makeTempDir("paths");
    const first = plannedWorktreePath(root, "owner/repo", 123, "run-a");
    const second = plannedWorktreePath(root, "owner/repo", 123, "run-b");
    const third = plannedWorktreePath(root, "owner/repo", 124, "run-a");
    expect(first).not.toBe(second);
    expect(first).not.toBe(third);
    expect(first).toContain(path.join("owner--repo", "issue-123", "run-a"));
    expect(plannedWorktreePath(root, "../owner/../../repo", 1, "run")).toContain(root);
  });
});
