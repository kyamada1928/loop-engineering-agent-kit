import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function importAuto() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-auto-onboarding/auto.mjs");
}

async function importRegistry() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-registry/registry.mjs");
}

async function importFleetScanner() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-scanner/scanner.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-auto-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(repoPath: string, identity: string, branch = "main"): Promise<void> {
  await fs.mkdir(repoPath, { recursive: true });
  await fs.writeFile(path.join(repoPath, "README.md"), `# ${identity}\n`);
  execFileSync("git", ["init", "--initial-branch", branch], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/${identity}.git`], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`], {
    cwd: repoPath,
    stdio: "ignore",
  });
}

async function writeReadyFiles(repoPath: string): Promise<void> {
  await fs.writeFile(path.join(repoPath, "AGENTS.md"), "# Agents\n");
  await fs.writeFile(
    path.join(repoPath, ".agent-kit.yml"),
    [
      "schemaVersion: 1",
      "agentKitVersion: 0.2.1",
      "project:",
      "  type: nodejs",
      "commands:",
      "  test: npm test",
      "permissions:",
      "  protectedPaths:",
      "    - .env*",
      "verificationCommands:",
      "  - id: test",
      "    argv:",
      "      - npm",
      "      - test",
      "",
    ].join("\n"),
  );
}

function commitAll(repoPath: string): void {
  execFileSync("git", ["add", "."], { cwd: repoPath, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=Agent Kit Test", "-c", "user.email=agent-kit@example.invalid", "commit", "-m", "fixture"],
    { cwd: repoPath, stdio: "ignore" },
  );
}

function repo(repoKey: string, identity: string, repoPath: string, state: string, reasonCode: string | null = null) {
  const [owner, name] = identity.split("/");
  return {
    repoKey,
    owner,
    repo: name,
    identity,
    local: {
      path: repoPath,
      realPath: fsSync.existsSync(repoPath) ? fsSync.realpathSync(repoPath) : path.resolve(repoPath),
    },
    defaultBranch: "main",
    state,
    discoveredAt: "2026-07-29T00:00:00.000Z",
    activatedAt: state === "ACTIVE" ? "2026-07-29T00:00:00.000Z" : null,
    lastHealthCheckAt: null,
    reasonCode,
  };
}

function registry(repositories: ReturnType<typeof repo>[]) {
  return { schemaVersion: 1, repositories };
}

function discoveryRecord(identity: string, relativePath: string) {
  return {
    classification: "ELIGIBLE",
    githubOwnerRepo: identity,
    relativePath,
    defaultBranch: "main",
    canonicalCheckout: true,
  };
}

function passingChecks(labelStore = new Set<string>()) {
  return {
    listGithubLabels: () => [...labelStore],
    createGithubLabel: (label: { name: string }) => labelStore.add(label.name),
    runDoctor: () => ({ ok: true }),
    runVerification: () => ({ ok: true }),
    runIsolatedParity: () => ({ ok: true }),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("fleet future repository auto-onboarding", () => {
  it("does nothing when discovery finds no new eligible repositories", async () => {
    const { runFleetAutoOnboardingCycle } = await importAuto();
    const base = await makeTempDir("none");
    const bookshelf = path.join(base, "BookShelf");
    await fs.mkdir(bookshelf, { recursive: true });
    const result = await runFleetAutoOnboardingCycle({
      registry: registry([repo("bookshelf", "kyamada1928/BookShelf", bookshelf, "ACTIVE")]),
      discovery: { repositories: [discoveryRecord("kyamada1928/BookShelf", "BookShelf")] },
      fleetRoot: base,
      checks: passingChecks(),
      dryRun: true,
    });
    expect(result.summary).toMatchObject({ newEligible: 0, registered: 0, activated: 0, blocked: 0 });
    expect(result.registry.repositories).toHaveLength(1);
  });

  it("registers one new eligible ready repo, onboards it, and syncs authorization for ACTIVE only", async () => {
    const { runFleetAutoOnboardingCycle, syncActiveAuthorization, persistAuthorizationSync, serializeRepoMap } = await importAuto();
    const { createEmptyRegistry } = await importRegistry();
    const base = await makeTempDir("ready");
    const ready = path.join(base, "ReadyRepo");
    await initRepo(ready, "kyamada1928/ReadyRepo");
    await writeReadyFiles(ready);
    commitAll(ready);
    const labels = new Set<string>();
    const result = await runFleetAutoOnboardingCycle({
      registry: createEmptyRegistry(),
      discovery: { repositories: [discoveryRecord("kyamada1928/ReadyRepo", "ReadyRepo")] },
      fleetRoot: base,
      checks: passingChecks(labels),
      dryRun: false,
      now: "2026-07-29T01:00:00.000Z",
    });
    expect(result.summary).toMatchObject({ newEligible: 1, registered: 1, activated: 1, blocked: 0 });
    expect(result.registry.repositories[0]).toMatchObject({ repoKey: "readyrepo", state: "ACTIVE" });
    const sync = syncActiveAuthorization({
      registry: result.registry,
      baseConfig: {
        schemaVersion: 1,
        repoMapFile: path.join(base, "repo-map.json"),
        allowedRepos: [],
        worktreeRoot: path.join(base, "worktrees"),
        stateRoot: path.join(base, "state"),
        workspaceWriteEnabled: true,
        localCommitEnabled: true,
        remotePublishEnabled: true,
      },
    });
    expect(sync.repoMap.repositories).toEqual({ readyrepo: ready });
    expect(sync.config.allowedRepos).toEqual([ready]);
    expect(sync.config.workspaceWriteEnabled).toBe(true);
    expect(sync.config.localCommitEnabled).toBe(true);
    expect(sync.config.remotePublishEnabled).toBe(true);
    const writes: string[] = [];
    await fs.writeFile(sync.config.repoMapFile, serializeRepoMap(sync.repoMap), { mode: 0o600 });
    persistAuthorizationSync(sync, {
      commitAtomicFileWrite: (targetPath: string) => {
        writes.push(targetPath);
      },
    });
    expect(writes).toEqual([]);
  });

  it("preserves Fleet write, local commit, and remote publish kill switches across authorization sync serialization", async () => {
    const { syncActiveAuthorization, serializeFleetScannerConfig } = await importAuto();
    const base = await makeTempDir("write-enabled-sync");
    const ready = path.join(base, "ReadyRepo");
    await initRepo(ready, "kyamada1928/ReadyRepo");
    const sync = syncActiveAuthorization({
      registry: registry([repo("readyrepo", "kyamada1928/ReadyRepo", ready, "ACTIVE")]),
      baseConfig: {
        schemaVersion: 1,
        repoMapFile: path.join(base, "repo-map.json"),
        allowedRepos: [],
        worktreeRoot: path.join(base, "worktrees"),
        stateRoot: path.join(base, "state"),
        workspaceWriteEnabled: true,
        localCommitEnabled: true,
        remotePublishEnabled: true,
      },
    });

    expect(sync.config.workspaceWriteEnabled).toBe(true);
    expect(sync.config.localCommitEnabled).toBe(true);
    expect(sync.config.remotePublishEnabled).toBe(true);
    expect(JSON.parse(serializeFleetScannerConfig(sync.config))).toMatchObject({ workspaceWriteEnabled: true, localCommitEnabled: true, remotePublishEnabled: true });

    const disabled = syncActiveAuthorization({
      registry: registry([repo("readyrepo", "kyamada1928/ReadyRepo", ready, "ACTIVE")]),
      baseConfig: {
        schemaVersion: 1,
        repoMapFile: path.join(base, "repo-map.json"),
        allowedRepos: [],
        worktreeRoot: path.join(base, "worktrees"),
        stateRoot: path.join(base, "state"),
        workspaceWriteEnabled: false,
        localCommitEnabled: false,
        remotePublishEnabled: false,
      },
    });
    expect(JSON.parse(serializeFleetScannerConfig(disabled.config))).toMatchObject({ workspaceWriteEnabled: false, localCommitEnabled: false, remotePublishEnabled: false });
  });

  it("keeps canonical and legacy Product Loop repo-map aliases across ACTIVE authorization sync", async () => {
    const { syncActiveAuthorization } = await importAuto();
    const base = await makeTempDir("product-loop-aliases");
    const product = path.join(base, "idea-foundry");
    await initRepo(product, "kyamada1928/idea-foundry");

    for (const [repoKey, identity] of [
      ["idea-foundry", "kyamada1928/idea-foundry"],
      ["loop-engineering-product", "kyamada1928/loop-engineering-product"],
    ] as const) {
      const activeRegistry = registry([repo(repoKey, identity, product, "ACTIVE")]);
      const sync = syncActiveAuthorization({
        registry: activeRegistry,
        baseConfig: {
          schemaVersion: 1,
          repoMapFile: path.join(base, `${repoKey}-repo-map.json`),
          allowedRepos: [],
          worktreeRoot: path.join(base, "worktrees"),
          stateRoot: path.join(base, "state"),
        },
      });

      expect(activeRegistry.repositories).toHaveLength(1);
      expect(sync.repoMap.repositories).toEqual({
        "idea-foundry": product,
        "loop-engineering-product": product,
      });
      expect(sync.config.allowedRepos).toEqual([product]);
    }
  });

  it("fails closed when a Product repo key is paired with a non-Product GitHub identity", async () => {
    const { syncActiveAuthorization } = await importAuto();
    const base = await makeTempDir("product-loop-identity-mismatch");
    const product = path.join(base, "idea-foundry");
    await initRepo(product, "kyamada1928/idea-foundry");

    expect(() => syncActiveAuthorization({
      registry: registry([repo("loop-engineering-product", "other-owner/unrelated", product, "ACTIVE")]),
      baseConfig: {
        schemaVersion: 1,
        repoMapFile: path.join(base, "repo-map.json"),
        allowedRepos: [],
        worktreeRoot: path.join(base, "worktrees"),
        stateRoot: path.join(base, "state"),
      },
    })).toThrow("Fleet Product Loop repository key/identity mismatch");
  });

  it("ignores non-git, non-GitHub, symlink, managed worktree, and duplicate discovery records", async () => {
    const { runFleetAutoOnboardingCycle } = await importAuto();
    const { createEmptyRegistry } = await importRegistry();
    const base = await makeTempDir("ignored");
    const result = await runFleetAutoOnboardingCycle({
      registry: createEmptyRegistry(),
      discovery: {
        repositories: [
          { classification: "INELIGIBLE", reason: "not-git-repository", relativePath: "Folder" },
          { classification: "INELIGIBLE", reason: "non-github-origin", relativePath: "GitNoGithub" },
          { classification: "INELIGIBLE", reason: "symlink-directory", relativePath: "LinkRepo" },
          { classification: "INELIGIBLE", reason: "managed-worktree", relativePath: "Worktree" },
          discoveryRecord("kyamada1928/Duplicate", "DuplicateA"),
          { ...discoveryRecord("kyamada1928/Duplicate", "DuplicateB"), reason: "duplicate-github-identity" },
        ],
      },
      fleetRoot: base,
      checks: passingChecks(),
      dryRun: true,
    });
    expect(result.summary).toMatchObject({ newEligible: 1, registered: 0 });
    expect(result.authorizationSync).toBeNull();
  });

  it("blocks new unready repositories without creating consumer files or authorizing them", async () => {
    const { runFleetAutoOnboardingCycle, syncActiveAuthorization } = await importAuto();
    const { createEmptyRegistry } = await importRegistry();
    const base = await makeTempDir("blocked");
    const unready = path.join(base, "UnreadyRepo");
    await initRepo(unready, "kyamada1928/UnreadyRepo");
    commitAll(unready);
    const before = execFileSync("git", ["-C", unready, "status", "--short"], { encoding: "utf8" });
    const result = await runFleetAutoOnboardingCycle({
      registry: createEmptyRegistry(),
      discovery: { repositories: [discoveryRecord("kyamada1928/UnreadyRepo", "UnreadyRepo")] },
      fleetRoot: base,
      checks: passingChecks(),
      dryRun: false,
    });
    expect(result.registry.repositories[0]).toMatchObject({ state: "BLOCKED", reasonCode: "MISSING_AGENTS" });
    expect(execFileSync("git", ["-C", unready, "status", "--short"], { encoding: "utf8" })).toBe(before);
    const sync = syncActiveAuthorization({
      registry: result.registry,
      baseConfig: {
        schemaVersion: 1,
        repoMapFile: path.join(base, "repo-map.json"),
        allowedRepos: [unready],
        worktreeRoot: path.join(base, "worktrees"),
        stateRoot: path.join(base, "state"),
      },
    });
    expect(sync.repoMap.repositories).toEqual({});
    expect(sync.config.allowedRepos).toEqual([]);
  });

  it("rejects duplicate clone/path drift and isolates repo-specific onboarding failure", async () => {
    const { runFleetAutoOnboardingCycle } = await importAuto();
    const base = await makeTempDir("drift");
    const original = path.join(base, "Original");
    const other = path.join(base, "Other");
    await fs.mkdir(original, { recursive: true });
    await initRepo(other, "kyamada1928/Other");
    await writeReadyFiles(other);
    commitAll(other);
    const result = await runFleetAutoOnboardingCycle({
      registry: registry([repo("original", "kyamada1928/Original", original, "ACTIVE")]),
      discovery: {
        repositories: [discoveryRecord("kyamada1928/Original", "Moved"), discoveryRecord("kyamada1928/Other", "Other")],
      },
      fleetRoot: base,
      checks: passingChecks(),
      dryRun: false,
    });
    expect(result.results.find((entry: { identity: string }) => entry.identity === "kyamada1928/Original")).toMatchObject({
      action: "existing-identity-drift",
      state: "ACTIVE",
    });
    expect(result.registry.repositories.find((entry: { repoKey: string }) => entry.repoKey === "other")).toMatchObject({
      state: "ACTIVE",
    });
  });

  it("does not re-onboard ACTIVE BookShelf, preserves dirty MapAlbum BLOCKED, and avoids verification storms", async () => {
    const { runFleetAutoOnboardingCycle } = await importAuto();
    const base = await makeTempDir("current");
    const bookshelf = path.join(base, "BookShelf");
    const mapalbum = path.join(base, "MapAlbum");
    await fs.mkdir(bookshelf, { recursive: true });
    await fs.mkdir(mapalbum, { recursive: true });
    let verificationCalls = 0;
    const result = await runFleetAutoOnboardingCycle({
      registry: registry([
        repo("bookshelf", "kyamada1928/BookShelf", bookshelf, "ACTIVE"),
        repo("mapalbum", "kyamada1928/MapAlbum", mapalbum, "BLOCKED", "DIRTY_CANONICAL_CHECKOUT"),
      ]),
      discovery: {
        repositories: [discoveryRecord("kyamada1928/BookShelf", "BookShelf"), discoveryRecord("kyamada1928/MapAlbum", "MapAlbum")],
      },
      fleetRoot: base,
      checks: { ...passingChecks(), runVerification: () => { verificationCalls += 1; return { ok: true }; } },
      dryRun: false,
    });
    expect(result.summary).toMatchObject({ newEligible: 0, recheckedBlocked: 0 });
    expect(verificationCalls).toBe(0);
    expect(result.registry.repositories.map((entry: { state: string }) => entry.state).sort()).toEqual(["ACTIVE", "BLOCKED"]);
  });

  it("keeps the renamed Product Loop ACTIVE and registers nothing new for checkouts still using its previous GitHub name", async () => {
    const { runFleetAutoOnboardingCycle } = await importAuto();
    const base = await makeTempDir("renamed-product-loop");
    const canonical = path.join(base, "idea-foundry");
    const staleClone = path.join(base, "idea-foundry-old-clone");
    await fs.mkdir(canonical, { recursive: true });
    await fs.mkdir(staleClone, { recursive: true });
    let verificationCalls = 0;
    const result = await runFleetAutoOnboardingCycle({
      registry: registry([repo("loop-engineering-product", "kyamada1928/loop-idea-foundry", canonical, "ACTIVE")]),
      discovery: {
        repositories: [
          discoveryRecord("kyamada1928/loop-idea-foundry", "idea-foundry"),
          discoveryRecord("kyamada1928/loop-engineering-product", "idea-foundry-old-clone"),
          discoveryRecord("kyamada1928/idea-foundry", "idea-foundry-older-clone"),
        ],
      },
      fleetRoot: base,
      checks: { ...passingChecks(), runVerification: () => { verificationCalls += 1; return { ok: true }; } },
      dryRun: false,
    });
    expect(result.summary).toMatchObject({ newEligible: 0, registered: 0, activated: 0 });
    expect(verificationCalls).toBe(0);
    expect(result.registry.repositories).toHaveLength(1);
    expect(result.registry.repositories[0]).toMatchObject({
      repoKey: "loop-engineering-product",
      identity: "kyamada1928/loop-idea-foundry",
      state: "ACTIVE",
    });
  });

  it("resumes ONBOARDING safely and keeps invalid repos BLOCKED", async () => {
    const { runFleetAutoOnboardingCycle } = await importAuto();
    const base = await makeTempDir("resume");
    const onboarding = path.join(base, "Onboarding");
    await initRepo(onboarding, "kyamada1928/Onboarding");
    await writeReadyFiles(onboarding);
    commitAll(onboarding);
    const result = await runFleetAutoOnboardingCycle({
      registry: registry([repo("onboarding", "kyamada1928/Onboarding", onboarding, "ONBOARDING")]),
      discovery: { repositories: [discoveryRecord("kyamada1928/Onboarding", "Onboarding")] },
      fleetRoot: base,
      checks: passingChecks(new Set(["agent:ready", "agent:running", "agent:analyzed", "agent:blocked", "agent:failed", "agent:write-approved", "agent:implementing", "agent:pr-open", "agent:done"])),
      dryRun: false,
    });
    expect(result.registry.repositories[0]).toMatchObject({ state: "ACTIVE" });
  });

  it("keeps Fleet Scanner issue scanning and max-one dispatch behavior after auto-onboarding integration", async () => {
    const { runFleetScan } = await importFleetScanner();
    const base = await makeTempDir("scanner");
    const active = path.join(base, "Active");
    await fs.mkdir(active, { recursive: true });
    const dispatches: string[] = [];
    const result = await runFleetScan({
      registry: registry([repo("active", "kyamada1928/Active", active, "ACTIVE")]),
      resolveRepoFromMap: () => active,
      autoOnboard: async ({ registry: current }: { registry: unknown }) => ({ registry: current, summary: { newEligible: 0 } }),
      listOpenIssues: () => [{ number: 3, state: "open", labels: [{ name: "agent:ready" }], created_at: "2026-07-29T01:00:00.000Z" }],
      runIssueScan: (options: { repoKey: string }) => {
        dispatches.push(options.repoKey);
        return { reasonCode: "issue-analyzed" };
      },
    });
    expect(result).toMatchObject({ selectedRepoKey: "active", dispatchInvoked: true });
    expect(dispatches).toEqual(["active"]);
  });
});
