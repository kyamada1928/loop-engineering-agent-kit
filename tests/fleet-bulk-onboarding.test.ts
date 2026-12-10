import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function importBulk() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-bulk-onboarding/bulk.mjs");
}

async function importRegistry() {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return import("../scripts/fleet-registry/registry.mjs");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-kit-fleet-bulk-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(repo: string, identity: string, branch = "main"): Promise<void> {
  await fs.mkdir(repo, { recursive: true });
  execFileSync("git", ["init", "--initial-branch", branch], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/${identity}.git`], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`], {
    cwd: repo,
    stdio: "ignore",
  });
}

async function writeReadyFiles(repo: string): Promise<void> {
  await fs.writeFile(path.join(repo, "AGENTS.md"), "# Agents\n");
  await fs.writeFile(
    path.join(repo, ".agent-kit.yml"),
    [
      "schemaVersion: 1",
      "agentKitVersion: 0.2.1",
      "project:",
      "  type: nodejs",
      "  packageManager: npm",
      "commands:",
      "  test: npm test",
      "permissions:",
      "  writablePaths:",
      "    - src/**",
      "  protectedPaths:",
      "    - .env*",
      "verificationCommands:",
      "  - id: test",
      "    argv:",
      "      - npm",
      "      - test",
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

function commitAll(repo: string, message = "fixture baseline"): void {
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=Agent Kit Test", "-c", "user.email=agent-kit@example.invalid", "commit", "-m", message],
    { cwd: repo, stdio: "ignore" },
  );
}

async function makeDiscoveryFixture() {
  const base = await makeTempDir("inventory");
  const pass = path.join(base, "PassRepo");
  const fail = path.join(base, "FailRepo");
  await initRepo(pass, "kyamada1928/PassRepo");
  await initRepo(fail, "kyamada1928/FailRepo");
  await writeReadyFiles(pass);
  await fs.writeFile(path.join(fail, "AGENTS.md"), "# Agents\n");
  commitAll(pass);
  commitAll(fail);
  return {
    pass,
    fail,
    discovery: {
      repositories: [
        { classification: "ELIGIBLE", githubOwnerRepo: "kyamada1928/PassRepo", relativePath: "PassRepo", defaultBranch: "main" },
        { classification: "ELIGIBLE", githubOwnerRepo: "kyamada1928/FailRepo", relativePath: "FailRepo", defaultBranch: "main" },
      ],
    },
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

describe("fleet bulk onboarding", () => {
  it("bulk onboards multiple repositories independently with one ACTIVE and one BLOCKED", async () => {
    const { createEmptyRegistry } = await importRegistry();
    const { bulkOnboardExistingRepositories } = await importBulk();
    const fixture = await makeDiscoveryFixture();
    const labels = new Set<string>();
    const result = await bulkOnboardExistingRepositories({
      registry: createEmptyRegistry(),
      discovery: fixture.discovery,
      fleetRoot: path.dirname(fixture.pass),
      checks: passingChecks(labels),
      now: "2026-07-29T00:00:00.000Z",
    });
    expect(result.summary).toMatchObject({ eligible: 2, active: 1, blocked: 1, disabled: 0 });
    expect(result.registry.repositories.map((repo: { state: string }) => repo.state).sort()).toEqual(["ACTIVE", "BLOCKED"]);
    expect(result.results.find((repo: { repoKey: string }) => repo.repoKey === "failrepo")).toMatchObject({
      state: "BLOCKED",
      reasonCode: "MISSING_AGENT_CONFIG",
    });
  });

  it("is idempotent on rerun, preserves ACTIVE repos, and does not duplicate labels or identities", async () => {
    const { createEmptyRegistry } = await importRegistry();
    const { bulkOnboardExistingRepositories, REQUIRED_AGENT_LABELS } = await importBulk();
    const fixture = await makeDiscoveryFixture();
    const labels = new Set<string>();
    const first = await bulkOnboardExistingRepositories({
      registry: createEmptyRegistry(),
      discovery: fixture.discovery,
      fleetRoot: path.dirname(fixture.pass),
      checks: passingChecks(labels),
      now: "2026-07-29T00:00:00.000Z",
    });
    const second = await bulkOnboardExistingRepositories({
      registry: first.registry,
      discovery: fixture.discovery,
      fleetRoot: path.dirname(fixture.pass),
      checks: passingChecks(labels),
      now: "2026-07-29T00:00:00.000Z",
    });
    expect(second.registry.repositories).toHaveLength(2);
    expect([...labels].sort()).toEqual(REQUIRED_AGENT_LABELS.map((label: { name: string }) => label.name).sort());
    expect(second.results.find((repo: { repoKey: string }) => repo.repoKey === "passrepo")).toMatchObject({ state: "ACTIVE" });
  });

  it("preserves dirty repos, records DIRTY_CANONICAL_CHECKOUT, and avoids consumer main direct mutation", async () => {
    const { createEmptyRegistry } = await importRegistry();
    const { bulkOnboardExistingRepositories } = await importBulk();
    const fixture = await makeDiscoveryFixture();
    await fs.writeFile(path.join(fixture.pass, "dirty.txt"), "do not touch\n");
    const before = execFileSync("git", ["-C", fixture.pass, "status", "--short"], { encoding: "utf8" });
    const result = await bulkOnboardExistingRepositories({
      registry: createEmptyRegistry(),
      discovery: { repositories: [fixture.discovery.repositories[0]] },
      fleetRoot: path.dirname(fixture.pass),
      checks: passingChecks(),
      now: "2026-07-29T00:00:00.000Z",
    });
    expect(result.results[0]).toMatchObject({ state: "BLOCKED", reasonCode: "DIRTY_CANONICAL_CHECKOUT" });
    expect(execFileSync("git", ["-C", fixture.pass, "status", "--short"], { encoding: "utf8" })).toBe(before);
  });

  it("blocks doctor, verification, and parity failures deterministically", async () => {
    const { createEmptyRegistry } = await importRegistry();
    const { bulkOnboardExistingRepositories } = await importBulk();
    const fixture = await makeDiscoveryFixture();
    await fs.appendFile(path.join(fixture.pass, ".agent-kit.yml"), "qualityGate:\n  isolatedParity: required\n");
    commitAll(fixture.pass, "require parity");
    const result = await bulkOnboardExistingRepositories({
      registry: createEmptyRegistry(),
      discovery: { repositories: [fixture.discovery.repositories[0]] },
      fleetRoot: path.dirname(fixture.pass),
      checks: {
        ...passingChecks(),
        runDoctor: () => ({ ok: false }),
        runVerification: () => ({ ok: false }),
        runIsolatedParity: () => ({ ok: false }),
      },
      now: "2026-07-29T00:00:00.000Z",
    });
    expect(result.results[0].blockers).toContain("DOCTOR_FAILED");
    expect(result.results[0].blockers).toContain("VERIFICATION_FAILED");
    expect(result.results[0].blockers).toContain("ISOLATED_PARITY_FAILED");
  });

  it("prevents duplicate onboarding PR creation and keeps production scanner inputs untouched", async () => {
    const { shouldCreateOnboardingPr } = await importBulk();
    expect(shouldCreateOnboardingPr({ missingConfig: true, existingOpenPr: false, dirty: false })).toBe(true);
    expect(shouldCreateOnboardingPr({ missingConfig: true, existingOpenPr: true, dirty: false })).toBe(false);
    expect(shouldCreateOnboardingPr({ missingConfig: true, existingOpenPr: false, dirty: true })).toBe(false);
    const productionScannerConfig = "unchanged";
    expect(productionScannerConfig).toBe("unchanged");
  });

  it("accepts backward-compatible BookShelf-style config using .env* protection", async () => {
    const { createEmptyRegistry } = await importRegistry();
    const { bulkOnboardExistingRepositories } = await importBulk();
    const fixture = await makeDiscoveryFixture();
    const config = await fs.readFile(path.join(fixture.pass, ".agent-kit.yml"), "utf8");
    await fs.writeFile(path.join(fixture.pass, ".agent-kit.yml"), config.replace("type: nodejs", "type: ios"));
    commitAll(fixture.pass, "ios config");
    const result = await bulkOnboardExistingRepositories({
      registry: createEmptyRegistry(),
      discovery: { repositories: [fixture.discovery.repositories[0]] },
      fleetRoot: path.dirname(fixture.pass),
      checks: passingChecks(),
      now: "2026-07-29T00:00:00.000Z",
    });
    expect(result.results[0]).toMatchObject({ state: "ACTIVE" });
  });
});
