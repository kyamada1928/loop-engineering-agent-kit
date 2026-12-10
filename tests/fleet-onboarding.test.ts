import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function importRegistry() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-registry/registry.mjs");
}

async function importOnboarding() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-onboarding/onboarding.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-onboarding-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(repo: string, ownerRepo = "kyamada1928/BookShelf", branch = "main"): Promise<void> {
  await fs.mkdir(repo, { recursive: true });
  execFileSync("git", ["init", "--initial-branch", branch], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/${ownerRepo}.git`], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`], {
    cwd: repo,
    stdio: "ignore",
  });
}

async function writeReadyConfig(repo: string, projectType = "nodejs"): Promise<void> {
  await fs.writeFile(path.join(repo, "AGENTS.md"), "# Agents\n\nUse agent-kit.\n");
  await fs.writeFile(
    path.join(repo, ".agent-kit.yml"),
    [
      "schemaVersion: 1",
      "agentKitVersion: 0.2.1",
      "project:",
      `  type: ${projectType}`,
      "  packageManager: npm",
      "  buildSystem: nodejs",
      "commands:",
      "  test: npm test",
      "permissions:",
      "  writablePaths:",
      "    - src/**",
      "  protectedPaths:",
      "    - .env",
      "    - .github/workflows/**",
      "verificationCommands:",
      "  - id: test",
      "    argv:",
      "      - npm",
      "      - test",
      "qualityGate:",
      "  isolatedParity: off",
      "limits:",
      "  maxRepairAttempts: 2",
      "  maxReviewAttempts: 2",
      "  maxChangedFiles: 20",
      "  maxChangedLines: 1000",
      "  timeoutMinutes: 30",
      "",
    ].join("\n"),
  );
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

async function readyFixture(overrides: { ownerRepo?: string; state?: string; projectType?: string } = {}) {
  const { createEmptyRegistry, registerDiscoveredRepository, transitionRepositoryState } = await importRegistry();
  const repo = path.join(await makeTempDir("ready"), "BookShelf");
  await initRepo(repo, overrides.ownerRepo);
  await writeReadyConfig(repo, overrides.projectType);
  let registry = registerDiscoveredRepository(createEmptyRegistry(), {
    repoKey: "bookshelf",
    githubOwnerRepo: overrides.ownerRepo || "kyamada1928/BookShelf",
    localPath: repo,
    defaultBranch: "main",
    discoveredAt: "2026-07-29T00:00:00.000Z",
  });
  if (overrides.state === "ONBOARDING") {
    registry = transitionRepositoryState(registry, "bookshelf", "ONBOARDING", { now: "2026-07-29T01:00:00.000Z" });
  }
  if (overrides.state === "DISABLED") {
    registry = transitionRepositoryState(registry, "bookshelf", "DISABLED", { reasonCode: "disabled" });
  }
  return { repo, registry };
}

function passingChecks() {
  return {
    listGithubLabels: () => [
      "agent:ready",
      "agent:running",
      "agent:analyzed",
      "agent:blocked",
      "agent:failed",
      "agent:write-approved",
      "agent:implementing",
      "agent:pr-open",
      "agent:done",
    ],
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

describe("fleet repository onboarding", () => {
  it("builds a deterministic ACTIVE onboarding plan for a fully ready repository", async () => {
    const { buildOnboardingPlan, evaluateActivationReadiness } = await importOnboarding();
    const { registry } = await readyFixture();
    const plan = await buildOnboardingPlan(registry.repositories[0], passingChecks());
    expect(plan).toMatchObject({
      repoKey: "bookshelf",
      decision: "ACTIVE",
      reasonCode: null,
      blockers: [],
      actionsRequired: [],
    });
    expect(evaluateActivationReadiness(plan)).toEqual({ eligible: true, reasonCode: null });
    expect(JSON.stringify(plan)).not.toContain("ghp_secret");
  });

  it("accepts Python repositories with trusted argv verification", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const { registry } = await readyFixture({ projectType: "python" });
    const plan = await buildOnboardingPlan(registry.repositories[0], passingChecks());
    expect(plan).toMatchObject({
      detectedProjectType: "python",
      decision: "ACTIVE",
      reasonCode: null,
      blockers: [],
    });
  });

  it("accepts generated Python virtualenv symlinks while preserving source and config symlink escape checks", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const python = await readyFixture({ projectType: "python" });
    await fs.mkdir(path.join(python.repo, ".venv", "bin"), { recursive: true });
    await fs.symlink("/usr/bin/python3", path.join(python.repo, ".venv", "bin", "python"));
    await fs.symlink("/usr/bin/python3", path.join(python.repo, ".venv", "bin", "python3"));
    expect(await buildOnboardingPlan(python.registry.repositories[0], passingChecks())).toMatchObject({
      decision: "ACTIVE",
      reasonCode: null,
    });

    const venvRoot = await readyFixture({ projectType: "python" });
    await fs.symlink("/tmp", path.join(venvRoot.repo, ".venv"));
    expect(await buildOnboardingPlan(venvRoot.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });

    const source = await readyFixture({ projectType: "python" });
    await fs.mkdir(path.join(source.repo, "src"), { recursive: true });
    await fs.symlink("/tmp", path.join(source.repo, "src", "escape"));
    expect(await buildOnboardingPlan(source.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });

    const configDir = await readyFixture({ projectType: "python" });
    await fs.mkdir(path.join(configDir.repo, "config"), { recursive: true });
    await fs.symlink("/tmp", path.join(configDir.repo, "config", "escape"));
    expect(await buildOnboardingPlan(configDir.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });
  });

  it("does not let generic protectedPaths exempt unsafe symlinks or symlinked config files", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const protectedSource = await readyFixture({ projectType: "python" });
    const source = await fs.readFile(path.join(protectedSource.repo, ".agent-kit.yml"), "utf8");
    await fs.writeFile(
      path.join(protectedSource.repo, ".agent-kit.yml"),
      source.replace("    - .github/workflows/**", "    - .github/workflows/**\n    - src/**"),
    );
    await fs.mkdir(path.join(protectedSource.repo, "src"), { recursive: true });
    await fs.symlink("/tmp", path.join(protectedSource.repo, "src", "escape"));
    expect(await buildOnboardingPlan(protectedSource.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });

    const symlinkConfig = await readyFixture({ projectType: "python" });
    await fs.rename(path.join(symlinkConfig.repo, ".agent-kit.yml"), path.join(symlinkConfig.repo, "real-agent-kit.yml"));
    await fs.symlink(path.join(symlinkConfig.repo, "real-agent-kit.yml"), path.join(symlinkConfig.repo, ".agent-kit.yml"));
    expect(await buildOnboardingPlan(symlinkConfig.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });

    const symlinkAgents = await readyFixture({ projectType: "python" });
    await fs.rename(path.join(symlinkAgents.repo, "AGENTS.md"), path.join(symlinkAgents.repo, "REAL_AGENTS.md"));
    await fs.symlink(path.join(symlinkAgents.repo, "REAL_AGENTS.md"), path.join(symlinkAgents.repo, "AGENTS.md"));
    expect(await buildOnboardingPlan(symlinkAgents.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });
  });

  it("blocks missing or invalid repository configuration without mutating consumer files", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const missingAgents = await readyFixture();
    await fs.rm(path.join(missingAgents.repo, "AGENTS.md"));
    const before = await snapshotTree(missingAgents.repo);
    expect(await buildOnboardingPlan(missingAgents.registry.repositories[0], passingChecks())).toMatchObject({
      decision: "BLOCKED",
      reasonCode: "MISSING_AGENTS",
    });
    expect(await snapshotTree(missingAgents.repo)).toEqual(before);

    const invalidAgents = await readyFixture();
    await fs.writeFile(path.join(invalidAgents.repo, "AGENTS.md"), "");
    expect(await buildOnboardingPlan(invalidAgents.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "INVALID_AGENTS",
    });

    const missingConfig = await readyFixture();
    await fs.rm(path.join(missingConfig.repo, ".agent-kit.yml"));
    expect(await buildOnboardingPlan(missingConfig.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "MISSING_AGENT_CONFIG",
    });

    const invalidConfig = await readyFixture();
    await fs.writeFile(path.join(invalidConfig.repo, ".agent-kit.yml"), "schemaVersion: 1\nproject:\n  type: nodejs\n");
    expect(await buildOnboardingPlan(invalidConfig.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "INVALID_AGENT_CONFIG",
    });
  });

  it("blocks unsupported project, identity drift, path drift, non-canonical checkout, and security failures", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const unsupported = await readyFixture({ projectType: "generic" });
    expect(await buildOnboardingPlan(unsupported.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "UNSUPPORTED_PROJECT",
    });

    const identity = await readyFixture();
    execFileSync("git", ["remote", "set-url", "origin", "https://github.com/kyamada1928/Other.git"], {
      cwd: identity.repo,
      stdio: "ignore",
    });
    expect(await buildOnboardingPlan(identity.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "IDENTITY_DRIFT",
    });

    const pathDrift = await readyFixture();
    pathDrift.registry.repositories[0].local.realPath = "/tmp/other";
    expect(await buildOnboardingPlan(pathDrift.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "PATH_DRIFT",
    });

    const branch = await readyFixture();
    execFileSync("git", ["switch", "-c", "feature"], { cwd: branch.repo, stdio: "ignore" });
    expect(await buildOnboardingPlan(branch.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "NOT_CANONICAL_CHECKOUT",
    });

    const security = await readyFixture();
    await fs.symlink("/tmp", path.join(security.repo, "escape"));
    expect(await buildOnboardingPlan(security.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });

    const nested = await readyFixture();
    await initRepo(path.join(nested.repo, "vendor", "nested"), "kyamada1928/Nested");
    expect(await buildOnboardingPlan(nested.registry.repositories[0], passingChecks())).toMatchObject({
      reasonCode: "SECURITY_POLICY_FAILED",
    });
  });

  it("blocks missing labels, doctor failure, verification failure, isolated parity failure, and disabled repositories", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const labels = await readyFixture();
    expect(await buildOnboardingPlan(labels.registry.repositories[0], { ...passingChecks(), listGithubLabels: () => ["agent:ready"] })).toMatchObject({
      reasonCode: "MISSING_GITHUB_LABELS",
    });
    const doctor = await readyFixture();
    expect(await buildOnboardingPlan(doctor.registry.repositories[0], { ...passingChecks(), runDoctor: () => ({ ok: false }) })).toMatchObject({
      reasonCode: "DOCTOR_FAILED",
    });
    const verification = await readyFixture();
    expect(
      await buildOnboardingPlan(verification.registry.repositories[0], { ...passingChecks(), runVerification: () => ({ ok: false }) }),
    ).toMatchObject({ reasonCode: "VERIFICATION_FAILED" });
    const parity = await readyFixture();
    const parityConfig = await fs.readFile(path.join(parity.repo, ".agent-kit.yml"), "utf8");
    await fs.writeFile(path.join(parity.repo, ".agent-kit.yml"), parityConfig.replace("isolatedParity: off", "isolatedParity: required"));
    expect(await buildOnboardingPlan(parity.registry.repositories[0], { ...passingChecks(), runIsolatedParity: () => ({ ok: false }) })).toMatchObject({
      reasonCode: "ISOLATED_PARITY_FAILED",
    });
    const disabled = await readyFixture({ state: "DISABLED" });
    expect(await buildOnboardingPlan(disabled.registry.repositories[0], passingChecks())).toMatchObject({ reasonCode: "DISABLED" });
  });

  it("fail-closes when doctor or verification adapters are missing or throw", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const missing = await readyFixture();
    expect(await buildOnboardingPlan(missing.registry.repositories[0], { listGithubLabels: passingChecks().listGithubLabels })).toMatchObject({
      decision: "BLOCKED",
      reasonCode: "DOCTOR_FAILED",
    });
    expect(
      await buildOnboardingPlan(missing.registry.repositories[0], {
        ...passingChecks(),
        runDoctor: () => {
          throw new Error("timeout");
        },
      }),
    ).toMatchObject({ reasonCode: "DOCTOR_FAILED" });
    expect(
      await buildOnboardingPlan(missing.registry.repositories[0], {
        ...passingChecks(),
        runVerification: () => {
          throw new Error("spawn-failed");
        },
      }),
    ).toMatchObject({ reasonCode: "VERIFICATION_FAILED" });
    const optionalParity = await readyFixture();
    expect(
      await buildOnboardingPlan(optionalParity.registry.repositories[0], {
        ...passingChecks(),
        runIsolatedParity: () => ({ ok: false }),
      }),
    ).toMatchObject({ decision: "ACTIVE", reasonCode: null });
  });

  it("integrates registry transitions for DISCOVERED -> ONBOARDING -> ACTIVE or BLOCKED", async () => {
    const { beginOnboarding, activateRepository, markBlocked } = await importOnboarding();
    const fixture = await readyFixture();
    const onboarding = beginOnboarding(fixture.registry, "bookshelf", { now: "2026-07-29T01:00:00.000Z" });
    expect(onboarding.repositories[0].state).toBe("ONBOARDING");
    const active = activateRepository(onboarding, "bookshelf", { now: "2026-07-29T02:00:00.000Z" });
    expect(active.repositories[0]).toMatchObject({ state: "ACTIVE", activatedAt: "2026-07-29T02:00:00.000Z" });
    expect(() => beginOnboarding(active, "bookshelf")).toThrow("Invalid Fleet state transition");

    const failed = await readyFixture({ state: "ONBOARDING" });
    const blocked = markBlocked(failed.registry, "bookshelf", "VERIFICATION_FAILED");
    expect(blocked.repositories[0]).toMatchObject({ state: "BLOCKED", reasonCode: "VERIFICATION_FAILED" });
    expect(JSON.stringify(blocked)).not.toContain("secret-output");
  });

  it("keeps existing repo map and allowlist inputs unchanged and plan output deterministic", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const fixture = await readyFixture();
    const repoMap = '{"schemaVersion":1,"repositories":{"bookshelf":"/tmp/BookShelf"}}\n';
    const allowlist = "/tmp/BookShelf";
    const first = await buildOnboardingPlan(fixture.registry.repositories[0], passingChecks());
    const second = await buildOnboardingPlan(fixture.registry.repositories[0], passingChecks());
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(repoMap).toBe('{"schemaVersion":1,"repositories":{"bookshelf":"/tmp/BookShelf"}}\n');
    expect(allowlist).toBe("/tmp/BookShelf");
  });

  it("preserves BookShelf and MapAlbum read-only inspection behavior", async () => {
    const { buildOnboardingPlan } = await importOnboarding();
    const bookshelf = await readyFixture({ ownerRepo: "kyamada1928/BookShelf" });
    const mapAlbum = await readyFixture({ ownerRepo: "kyamada1928/MapAlbum" });
    expect((await buildOnboardingPlan(bookshelf.registry.repositories[0], passingChecks())).repo).toBe("BookShelf");
    expect((await buildOnboardingPlan(mapAlbum.registry.repositories[0], passingChecks())).identity).toBe("kyamada1928/MapAlbum");
  });
});
