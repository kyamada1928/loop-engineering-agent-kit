import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];
const itUnix = process.platform === "win32" ? it.skip : it;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(repo: string, origin?: string, branch = "main"): Promise<void> {
  await fs.mkdir(repo, { recursive: true });
  execFileSync("git", ["init", "--initial-branch", branch], { cwd: repo, stdio: "ignore" });
  if (origin) execFileSync("git", ["remote", "add", "origin", origin], { cwd: repo, stdio: "ignore" });
}

async function snapshotTree(dir: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function walk(current: string): Promise<void> {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const relative = path.relative(dir, fullPath);
      const stat = await fs.lstat(fullPath);
      entries.set(relative, `${stat.mode}:${stat.size}:${stat.mtimeMs}`);
      if (entry.isDirectory()) await walk(fullPath);
    }
  }
  await walk(dir);
  return entries;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("fleet discovery", () => {
  it("classifies repositories without mutating discovered repository files", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { discoverFleet } = await import("../scripts/fleet-discovery/discovery.mjs");
    const fleetRoot = await makeTempDir("root");
    const managedRoot = await makeTempDir("managed worktrees");

    const github = path.join(fleetRoot, "normal repo");
    await initRepo(github, "git@github.com:kyamada1928/normal-repo.git", "main");
    execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: github,
      stdio: "ignore",
    });

    const nonGit = path.join(fleetRoot, "not-git");
    await fs.mkdir(nonGit);

    const withoutOrigin = path.join(fleetRoot, "without-origin");
    await initRepo(withoutOrigin);

    const nonGithub = path.join(fleetRoot, "gitlab");
    await initRepo(nonGithub, "https://gitlab.com/kyamada1928/not-github.git");

    const malformedGithub = path.join(fleetRoot, "malformed-github");
    await initRepo(malformedGithub, "https://github.com/kyamada1928/not/repo.git");

    const unknownDefault = path.join(fleetRoot, "unknown-default");
    await initRepo(unknownDefault, "https://github.com/kyamada1928/unknown-default.git", "feature-work");

    const self = path.join(fleetRoot, "koki-agent-kit");
    await initRepo(self, "https://github.com/kyamada1928/koki-agent-kit.git");

    const selfOldName = path.join(fleetRoot, "kit-clone-old-name");
    await initRepo(selfOldName, "https://github.com/kyamada1928/koki-agent-kit.git");

    const selfNewName = path.join(fleetRoot, "kit-clone-new-name");
    await initRepo(selfNewName, "git@github.com:kyamada1928/loop-agent-kit.git");

    const parent = path.join(fleetRoot, "parent");
    await initRepo(parent, "https://github.com/kyamada1928/parent.git");
    const nested = path.join(parent, "vendor", "nested");
    await initRepo(nested, "https://github.com/kyamada1928/nested.git");

    const duplicate = path.join(fleetRoot, "z-duplicate");
    await initRepo(duplicate, "https://github.com/kyamada1928/parent.git");

    const malformed = path.join(fleetRoot, "malformed");
    await fs.mkdir(path.join(malformed, ".git"), { recursive: true });

    const managed = path.join(managedRoot, "repo-worktree");
    await initRepo(managed, "https://github.com/kyamada1928/managed.git");

    const before = await snapshotTree(fleetRoot);
    const result = await discoverFleet({
      fleetRoot,
      selfPath: self,
      managedWorktreeRoot: managedRoot,
      maxDepth: 4,
    });
    const after = await snapshotTree(fleetRoot);

    expect(after).toEqual(before);
    expect(result.summary.total).toBeGreaterThanOrEqual(8);

    const byName = new Map(result.repositories.map((repo: { name: string }) => [repo.name, repo]));
    expect(byName.get("normal repo")).toMatchObject({
      classification: "ELIGIBLE",
      state: "DISCOVERED",
      githubOwnerRepo: "kyamada1928/normal-repo",
      defaultBranch: "main",
      canonicalCheckout: true,
    });
    expect(byName.get("not-git")).toMatchObject({ classification: "INELIGIBLE", reason: "not-git-repository" });
    expect(byName.get("without-origin")).toMatchObject({ classification: "INELIGIBLE", reason: "missing-origin" });
    expect(byName.get("gitlab")).toMatchObject({ classification: "INELIGIBLE", reason: "non-github-origin" });
    expect(byName.get("malformed-github")).toMatchObject({
      classification: "INELIGIBLE",
      reason: "non-github-origin",
    });
    expect(byName.get("unknown-default")).toMatchObject({
      classification: "ELIGIBLE",
      defaultBranch: null,
      canonicalCheckout: false,
    });
    expect(byName.get("koki-agent-kit")).toMatchObject({ classification: "INELIGIBLE", reason: "self-repository" });
    // Other checkouts of agent-kit stay out of the Fleet under its current and previous GitHub names.
    expect(byName.get("kit-clone-old-name")).toMatchObject({ classification: "INELIGIBLE", reason: "self-repository" });
    expect(byName.get("kit-clone-new-name")).toMatchObject({ classification: "INELIGIBLE", reason: "self-repository" });
    expect(byName.get("nested")).toMatchObject({ classification: "INELIGIBLE", reason: "nested-repository" });
    expect(byName.get("z-duplicate")).toMatchObject({
      classification: "INELIGIBLE",
      reason: "duplicate-github-identity",
    });
    expect(byName.get("malformed")).toMatchObject({ classification: "INELIGIBLE", reason: "malformed-git-metadata" });

    expect(result.repositories.some((repo: { githubOwnerRepo?: string }) => repo.githubOwnerRepo === "kyamada1928/managed")).toBe(
      false,
    );
  });

  itUnix("skips symlink directories and root escapes", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { discoverFleet } = await import("../scripts/fleet-discovery/discovery.mjs");
    const fleetRoot = await makeTempDir("symlink-root");
    const outside = await makeTempDir("outside");
    const outsideRepo = path.join(outside, "outside-repo");
    await initRepo(outsideRepo, "https://github.com/kyamada1928/outside.git");
    await fs.symlink(outsideRepo, path.join(fleetRoot, "symlinked"));

    const result = await discoverFleet({ fleetRoot, selfPath: root, maxDepth: 2 });

    expect(result.repositories).toContainEqual(
      expect.objectContaining({ name: "symlinked", classification: "INELIGIBLE", reason: "symlink-directory" }),
    );
    expect(result.repositories.some((repo: { githubOwnerRepo?: string }) => repo.githubOwnerRepo === "kyamada1928/outside")).toBe(
      false,
    );
  });

  it("sanitizes line-oriented summary output", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { formatFleetSummary } = await import("../scripts/fleet-discovery/output.mjs");
    const output = formatFleetSummary({
      fleetRoot: "configured-fleet-root",
      summary: { total: 1, eligible: 1, ineligible: 0 },
      repositories: [
        {
          classification: "ELIGIBLE",
          relativePath: "repo\nfake",
          githubOwnerRepo: "owner/\u001B[31mrepo",
          reason: "eligible-github-repository",
        },
      ],
    });

    expect(output).toContain("repo?fake");
    expect(output).toContain("owner/?[31mrepo");
    expect(output).not.toContain("repo\nfake");
    expect(output).not.toContain("\u001B");
  });
});
