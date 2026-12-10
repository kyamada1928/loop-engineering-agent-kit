import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const itUnix = process.platform === "win32" ? it.skip : it;

async function importRegistry() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-registry/registry.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-registry-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(repo: string, origin: string, branch = "main"): Promise<void> {
  await fs.mkdir(repo, { recursive: true });
  execFileSync("git", ["init", "--initial-branch", branch], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`], {
    cwd: repo,
    stdio: "ignore",
  });
}

async function snapshotTree(dir: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function walk(current: string): Promise<void> {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const stat = await fs.lstat(fullPath);
      entries.set(path.relative(dir, fullPath), `${stat.mode}:${stat.size}:${stat.mtimeMs}`);
      if (entry.isDirectory()) await walk(fullPath);
    }
  }
  await walk(dir);
  return entries;
}

function sampleDiscovery(overrides: Record<string, unknown> = {}) {
  return {
    repoKey: "bookshelf",
    githubOwnerRepo: "kyamada1928/BookShelf",
    localPath: "/tmp/BookShelf",
    defaultBranch: "main",
    discoveredAt: "2026-07-29T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("fleet registry model", () => {
  it("creates and lists an empty registry", async () => {
    const { createEmptyRegistry, listRepositories } = await importRegistry();
    const registry = createEmptyRegistry();
    expect(registry).toEqual({ schemaVersion: 1, repositories: [] });
    expect(listRepositories(registry)).toEqual([]);
  });

  it("registers a discovered repository without activating it", async () => {
    const { createEmptyRegistry, getRepository, registerDiscoveredRepository } = await importRegistry();
    const registry = createEmptyRegistry();
    const updated = registerDiscoveredRepository(registry, sampleDiscovery());
    expect(getRepository(updated, "bookshelf")).toMatchObject({
      repoKey: "bookshelf",
      owner: "kyamada1928",
      repo: "BookShelf",
      identity: "kyamada1928/BookShelf",
      state: "DISCOVERED",
      activatedAt: null,
      lastHealthCheckAt: null,
      reasonCode: null,
      defaultBranch: "main",
    });
  });

  it("rejects duplicate identities, local paths, repo keys, malformed identity, and invalid state", async () => {
    const { createEmptyRegistry, registerDiscoveredRepository, validateRegistry } = await importRegistry();
    const registry = registerDiscoveredRepository(createEmptyRegistry(), sampleDiscovery());
    expect(() =>
      registerDiscoveredRepository(registry, sampleDiscovery({ repoKey: "bookshelf-copy", localPath: "/tmp/copy" })),
    ).toThrow("Duplicate GitHub identity");
    expect(() =>
      registerDiscoveredRepository(
        registry,
        sampleDiscovery({ repoKey: "other", githubOwnerRepo: "kyamada1928/Other", localPath: "/tmp/BookShelf" }),
      ),
    ).toThrow("Duplicate local identity");
    expect(() =>
      registerDiscoveredRepository(
        registry,
        sampleDiscovery({ githubOwnerRepo: "kyamada1928/Other", localPath: "/tmp/other" }),
      ),
    ).toThrow("Duplicate repoKey");
    expect(() =>
      registerDiscoveredRepository(
        createEmptyRegistry(),
        sampleDiscovery({ githubOwnerRepo: "kyamada1928/not/a/repo" }),
      ),
    ).toThrow("Malformed GitHub owner/repo");
    expect(() =>
      validateRegistry({
        schemaVersion: 1,
        repositories: [{ ...registerDiscoveredRepository(createEmptyRegistry(), sampleDiscovery()).repositories[0], state: "READY" }],
      }),
    ).toThrow("Invalid Fleet state");
  });

  it("validates transitions and disabled handling without silent invalid transitions", async () => {
    const { createEmptyRegistry, disableRepository, registerDiscoveredRepository, transitionRepositoryState } =
      await importRegistry();
    const registry = registerDiscoveredRepository(createEmptyRegistry(), sampleDiscovery());
    const onboarding = transitionRepositoryState(registry, "bookshelf", "ONBOARDING", {
      now: "2026-07-29T01:00:00.000Z",
    });
    expect(onboarding.repositories[0].state).toBe("ONBOARDING");
    const active = transitionRepositoryState(onboarding, "bookshelf", "ACTIVE", { now: "2026-07-29T02:00:00.000Z" });
    expect(active.repositories[0]).toMatchObject({ state: "ACTIVE", activatedAt: "2026-07-29T02:00:00.000Z" });
    expect(() => transitionRepositoryState(active, "bookshelf", "DISCOVERED")).toThrow("Invalid Fleet state transition");
    const disabled = disableRepository(active, "bookshelf", "human-disabled", { now: "2026-07-29T03:00:00.000Z" });
    expect(disabled.repositories[0]).toMatchObject({ state: "DISABLED", reasonCode: "human-disabled" });
    const rediscovered = transitionRepositoryState(disabled, "bookshelf", "DISCOVERED", {
      now: "2026-07-29T04:00:00.000Z",
      reasonCode: "reenabled",
    });
    expect(rediscovered.repositories[0]).toMatchObject({ state: "DISCOVERED", activatedAt: null, reasonCode: "reenabled" });
  });

  it("detects repository path and identity drift", async () => {
    const { createEmptyRegistry, detectDrift, registerDiscoveredRepository } = await importRegistry();
    const registry = registerDiscoveredRepository(createEmptyRegistry(), sampleDiscovery());
    expect(detectDrift(registry.repositories[0], sampleDiscovery())).toEqual([]);
    expect(detectDrift(registry.repositories[0], sampleDiscovery({ localPath: "/tmp/Other" }))).toContain("path-drift");
    expect(detectDrift(registry.repositories[0], sampleDiscovery({ githubOwnerRepo: "kyamada1928/Other" }))).toContain(
      "repository-identity-drift",
    );
  });
});

describe("fleet registry persistence", () => {
  it("safe-stops on unsupported schemaVersion and corrupted JSON", async () => {
    const { loadRegistry } = await importRegistry();
    const base = await makeTempDir("load");
    const unsupported = path.join(base, "unsupported.json");
    const corrupted = path.join(base, "corrupted.json");
    await fs.writeFile(unsupported, '{"schemaVersion":999,"repositories":[]}\n');
    await fs.writeFile(corrupted, '{"schemaVersion":');
    await expect(loadRegistry({ registryPath: unsupported })).rejects.toThrow("Unsupported Fleet registry schemaVersion");
    await expect(loadRegistry({ registryPath: corrupted })).rejects.toThrow("Fleet registry is corrupted JSON");
  });

  it("normalizes missing optional timestamps and reasonCode", async () => {
    const { loadRegistry } = await importRegistry();
    const base = await makeTempDir("optional");
    const registryPath = path.join(base, "fleet-registry.json");
    await fs.writeFile(
      registryPath,
      `${JSON.stringify({
        schemaVersion: 1,
        repositories: [
          {
            repoKey: "bookshelf",
            owner: "kyamada1928",
            repo: "BookShelf",
            identity: "kyamada1928/BookShelf",
            local: { path: "/tmp/BookShelf", realPath: "/tmp/BookShelf" },
            defaultBranch: "main",
            state: "DISCOVERED",
            discoveredAt: "2026-07-29T00:00:00.000Z",
          },
        ],
      })}\n`,
    );
    const registry = await loadRegistry({ registryPath });
    expect(registry.repositories[0]).toMatchObject({
      activatedAt: null,
      lastHealthCheckAt: null,
      reasonCode: null,
    });
  });

  itUnix("persists atomically with owner-only permissions and deterministic serialization", async () => {
    const { createEmptyRegistry, persistRegistry, registerDiscoveredRepository } = await importRegistry();
    const base = await makeTempDir("persist");
    const registryPath = path.join(base, "state", "fleet-registry.json");
    const registry = registerDiscoveredRepository(createEmptyRegistry(), sampleDiscovery());
    await persistRegistry(registry, { registryPath });
    const first = await fs.readFile(registryPath, "utf8");
    await persistRegistry(registry, { registryPath });
    const second = await fs.readFile(registryPath, "utf8");
    expect(second).toBe(first);
    expect(await fs.readdir(path.dirname(registryPath))).toEqual(["fleet-registry.json"]);
    expect((await fs.stat(path.dirname(registryPath))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(registryPath)).mode & 0o777).toBe(0o600);
  });

  it("does not persist secret or untrusted task fields", async () => {
    const { createEmptyRegistry, serializeRegistry, registerDiscoveredRepository } = await importRegistry();
    const registry = registerDiscoveredRepository(
      createEmptyRegistry(),
      sampleDiscovery({
        token: "ghp_secret",
        issueBody: "prompt",
        command: "rm -rf /",
      }),
    );
    const serialized = serializeRegistry(registry);
    expect(serialized).not.toContain("ghp_secret");
    expect(serialized).not.toContain("issueBody");
    expect(serialized).not.toContain("rm -rf");
  });
});

describe("fleet registry compatibility boundaries", () => {
  it("does not mutate existing repo maps or discovered target repositories", async () => {
    const { createEmptyRegistry, persistRegistry, registerDiscoveredRepository } = await importRegistry();
    const base = await makeTempDir("compat");
    const consumer = path.join(base, "BookShelf");
    await initRepo(consumer, "https://github.com/kyamada1928/BookShelf.git");
    const repoMap = path.join(base, "repo-map.json");
    await fs.writeFile(repoMap, '{"schemaVersion":1,"repositories":{"bookshelf":"/tmp/BookShelf"}}\n');
    const beforeRepo = await snapshotTree(consumer);
    const beforeMap = await fs.readFile(repoMap, "utf8");
    const registry = registerDiscoveredRepository(
      createEmptyRegistry(),
      sampleDiscovery({ localPath: consumer, discoveredAt: "2026-07-29T00:00:00.000Z" }),
    );
    await persistRegistry(registry, { registryPath: path.join(base, "state", "fleet-registry.json") });
    expect(await snapshotTree(consumer)).toEqual(beforeRepo);
    expect(await fs.readFile(repoMap, "utf8")).toBe(beforeMap);
  });

  it("keeps BookShelf discovery regression read-only", async () => {
    const { registerDiscoveredRepository, createEmptyRegistry } = await importRegistry();
    const registry = registerDiscoveredRepository(createEmptyRegistry(), sampleDiscovery());
    expect(registry.repositories[0]).toMatchObject({
      identity: "kyamada1928/BookShelf",
      repoKey: "bookshelf",
      state: "DISCOVERED",
      activatedAt: null,
    });
  });
});
