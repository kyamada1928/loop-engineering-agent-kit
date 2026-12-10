import fs from "node:fs";
import path from "node:path";
import { discoverFleet } from "../fleet-discovery/discovery.mjs";
import { resolveFleetRoot } from "../fleet-discovery/config.mjs";
import {
  getRepository,
  listRepositories,
  loadRegistry,
  persistRegistry,
  registerDiscoveredRepository,
  transitionRepositoryState,
} from "../fleet-registry/registry.mjs";
import { buildOnboardingPlan, markBlocked } from "../fleet-onboarding/onboarding.mjs";
import { commitAtomicFileWrite } from "../periodic-scanner/config.mjs";
import { FLEET_SCANNER_SCHEMA_VERSION } from "../fleet-scanner/constants.mjs";
import { REQUIRED_AGENT_LABELS } from "../fleet-bulk-onboarding/bulk.mjs";
import { getCanonicalProductRepoIdentity, getLegacyProductRepoIdentities, isProductRepoIdentity } from "../repository-identity/product-loop.mjs";

function repoKeyFromIdentity(identity) {
  return identity
    .split("/")[1]
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function localPathForRecord(record, fleetRoot) {
  return record.localPath || path.join(fleetRoot, record.relativePath);
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isEligibleRecord(record) {
  return record?.classification === "ELIGIBLE" && typeof record.githubOwnerRepo === "string";
}

function cloneRegistry(registry) {
  return JSON.parse(JSON.stringify(registry));
}

function markBlockedFromAnyState(registry, repoKey, reasonCode, now) {
  const current = getRepository(registry, repoKey);
  if (!current) throw new Error("Fleet repository not found");
  if (current.state === "BLOCKED") {
    const onboarding = transitionRepositoryState(registry, repoKey, "ONBOARDING", { now, reasonCode: null });
    return markBlocked(onboarding, repoKey, reasonCode, { now });
  }
  if (current.state === "DISCOVERED") {
    const onboarding = transitionRepositoryState(registry, repoKey, "ONBOARDING", { now, reasonCode: null });
    return markBlocked(onboarding, repoKey, reasonCode, { now });
  }
  if (current.state === "ONBOARDING") return markBlocked(registry, repoKey, reasonCode, { now });
  return registry;
}

function activateFromOnboarding(registry, repoKey, now) {
  return transitionRepositoryState(registry, repoKey, "ACTIVE", { now, reasonCode: null });
}

function existingDiscoveryDrift(repository, record, fleetRoot) {
  const localPath = localPathForRecord(record, fleetRoot);
  try {
    return realpath(localPath) !== repository.local.realPath;
  } catch {
    return true;
  }
}

function shouldResume(repository) {
  if (repository.state === "ONBOARDING") return true;
  if (repository.state !== "BLOCKED") return false;
  return repository.reasonCode !== "DIRTY_CANONICAL_CHECKOUT";
}

function ensureLabels(checks, repository) {
  const existing = new Set(checks.listGithubLabels?.(repository) || []);
  const created = [];
  for (const label of REQUIRED_AGENT_LABELS) {
    if (existing.has(label.name)) continue;
    checks.createGithubLabel?.(label, repository);
    existing.add(label.name);
    created.push(label.name);
  }
  return created;
}

async function onboardRepository(registry, repository, checks, now) {
  let next = registry;
  if (repository.state === "DISCOVERED") {
    next = transitionRepositoryState(next, repository.repoKey, "ONBOARDING", { now, reasonCode: null });
  }
  const current = getRepository(next, repository.repoKey);
  const labelsCreated = ensureLabels(checks, current);
  const plan = await buildOnboardingPlan(current, checks);
  if (plan.decision === "ACTIVE") {
    return {
      registry: activateFromOnboarding(next, repository.repoKey, now),
      state: "ACTIVE",
      reasonCode: null,
      blockers: [],
      labelsCreated,
      plan,
    };
  }
  return {
    registry: markBlockedFromAnyState(next, repository.repoKey, plan.reasonCode || "UNKNOWN", now),
    state: "BLOCKED",
    reasonCode: plan.reasonCode || "UNKNOWN",
    blockers: plan.blockers.map((blocker) => blocker.reasonCode),
    labelsCreated,
    plan,
  };
}

export function summarizeAutoOnboarding(registry, results, discovery) {
  return {
    discovered: discovery.repositories?.length || 0,
    eligible: (discovery.repositories || []).filter(isEligibleRecord).length,
    newEligible: results.filter((result) => result.action === "new").length,
    registered: results.filter((result) => result.registered).length,
    activated: results.filter((result) => result.state === "ACTIVE" && result.action !== "already-active").length,
    blocked: results.filter((result) => result.state === "BLOCKED" && result.action !== "already-blocked").length,
    recheckedBlocked: results.filter((result) => result.action === "rechecked-blocked").length,
    active: registry.repositories.filter((repository) => repository.state === "ACTIVE").length,
    blockedTotal: registry.repositories.filter((repository) => repository.state === "BLOCKED").length,
    disabled: registry.repositories.filter((repository) => repository.state === "DISABLED").length,
  };
}

export async function runFleetAutoOnboardingCycle(options = {}) {
  const now = options.now || new Date().toISOString();
  const fleetRoot = options.fleetRoot || resolveFleetRoot(options.env);
  const discovery = options.discovery || discoverFleet({ fleetRoot, managedWorktreeRoot: options.env?.AGENT_KIT_WORKTREE_ROOT });
  let nextRegistry = cloneRegistry(options.registry ?? (await (options.loadRegistry ?? loadRegistry)({ registryPath: options.registryPath })));
  const checks = options.checks || {};
  const results = [];
  const seenDiscoveryIdentities = new Set();

  for (const record of discovery.repositories || []) {
    if (!isEligibleRecord(record)) continue;
    const identity = record.githubOwnerRepo;
    const identityKey = identity.toLowerCase();
    if (seenDiscoveryIdentities.has(identityKey)) {
      results.push({ repoKey: repoKeyFromIdentity(identity), identity, action: "duplicate-discovery", state: "INELIGIBLE", reasonCode: "DUPLICATE_GITHUB_IDENTITY" });
      continue;
    }
    seenDiscoveryIdentities.add(identityKey);
    const repoKey = record.repoKey || repoKeyFromIdentity(identity);
    const localPath = localPathForRecord(record, fleetRoot);
    if (isProductRepoIdentity(identity)) {
      // Every GitHub name the Product Loop has had is one repository. A checkout under a
      // name other than the registered one is a stale clone, never a new Fleet member.
      const product = getRepository(nextRegistry, getCanonicalProductRepoIdentity().repoKey);
      if (product && product.identity.toLowerCase() !== identityKey) {
        results.push({ repoKey: product.repoKey, identity, action: "product-loop-alias", state: "INELIGIBLE", reasonCode: "PRODUCT_LOOP_ALIAS" });
        continue;
      }
    }
    let repository = getRepository(nextRegistry, repoKey) || getRepository(nextRegistry, identity);

    if (repository) {
      if (repository.identity.toLowerCase() === identity.toLowerCase() && existingDiscoveryDrift(repository, record, fleetRoot)) {
        results.push({ repoKey: repository.repoKey, identity, action: "existing-identity-drift", state: repository.state, reasonCode: "PATH_DRIFT" });
        continue;
      }
      if (repository.state === "ACTIVE") {
        results.push({ repoKey: repository.repoKey, identity, action: "already-active", state: "ACTIVE", reasonCode: null });
        continue;
      }
      if (repository.state === "DISABLED") {
        results.push({ repoKey: repository.repoKey, identity, action: "already-disabled", state: "DISABLED", reasonCode: "DISABLED" });
        continue;
      }
      if (!shouldResume(repository)) {
        results.push({ repoKey: repository.repoKey, identity, action: "already-blocked", state: repository.state, reasonCode: repository.reasonCode });
        continue;
      }
      if (options.dryRun) {
        results.push({ repoKey: repository.repoKey, identity, action: "would-resume", state: repository.state, reasonCode: repository.reasonCode });
        continue;
      }
      const outcome = await onboardRepository(nextRegistry, repository, checks, now);
      nextRegistry = outcome.registry;
      results.push({ repoKey: repository.repoKey, identity, action: "rechecked-blocked", ...outcome });
      continue;
    }

    results.push({ repoKey, identity, action: "new", state: "DISCOVERED", registered: !options.dryRun });
    if (options.dryRun) continue;

    try {
      nextRegistry = registerDiscoveredRepository(nextRegistry, {
        repoKey,
        githubOwnerRepo: identity,
        localPath,
        defaultBranch: record.defaultBranch ?? null,
        discoveredAt: now,
      });
      repository = getRepository(nextRegistry, repoKey);
      const outcome = await onboardRepository(nextRegistry, repository, checks, now);
      nextRegistry = outcome.registry;
      Object.assign(results[results.length - 1], outcome);
    } catch (error) {
      Object.assign(results[results.length - 1], {
        state: "BLOCKED",
        reasonCode: "UNKNOWN",
        blockers: ["UNKNOWN"],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const authorizationSync =
    options.syncAuthorization && options.baseConfig
      ? syncActiveAuthorization({ registry: nextRegistry, baseConfig: options.baseConfig })
      : null;

  if (!options.dryRun) {
    if (options.persistRegistry) await options.persistRegistry(nextRegistry);
    else if (options.registryPath) await persistRegistry(nextRegistry, { registryPath: options.registryPath });
    if (authorizationSync && options.persistAuthorization) await options.persistAuthorization(authorizationSync);
  }

  return {
    registry: nextRegistry,
    discovery,
    results,
    authorizationSync,
    summary: summarizeAutoOnboarding(nextRegistry, results, discovery),
  };
}

export function syncActiveAuthorization({ registry, baseConfig }) {
  const repositories = {};
  const allowedRepos = [];
  for (const repository of listRepositories(registry)) {
    if (repository.state !== "ACTIVE") continue;
    const productRepoKey = isProductRepoIdentity(repository.repoKey);
    const productGithubIdentity = isProductRepoIdentity(repository.identity);
    if (productRepoKey !== productGithubIdentity) throw new Error("Fleet Product Loop repository key/identity mismatch");
    const currentRealPath = realpath(repository.local.path);
    if (currentRealPath !== repository.local.realPath) throw new Error("Fleet ACTIVE repository path drift");
    repositories[repository.repoKey] = repository.local.path;
    if (productRepoKey) {
      const identities = [getCanonicalProductRepoIdentity(), ...getLegacyProductRepoIdentities()];
      for (const identity of identities) {
        const existingPath = repositories[identity.repoKey];
        if (existingPath && existingPath !== repository.local.path) {
          throw new Error("Fleet Product Loop alias conflicts with another ACTIVE repository");
        }
        repositories[identity.repoKey] = repository.local.path;
      }
    }
    allowedRepos.push(repository.local.path);
  }
  return {
    repoMap: {
      schemaVersion: 1,
      repositories,
    },
    config: {
      schemaVersion: FLEET_SCANNER_SCHEMA_VERSION,
      repoMapFile: baseConfig.repoMapFile,
      allowedRepos,
      worktreeRoot: baseConfig.worktreeRoot,
      stateRoot: baseConfig.stateRoot,
      workspaceWriteEnabled: baseConfig.workspaceWriteEnabled === true,
      localCommitEnabled: baseConfig.localCommitEnabled === true,
      remotePublishEnabled: baseConfig.remotePublishEnabled === true,
    },
  };
}

export function serializeRepoMap(repoMap) {
  const sorted = {};
  for (const key of Object.keys(repoMap.repositories).sort()) {
    sorted[key] = repoMap.repositories[key];
  }
  return `${JSON.stringify({ schemaVersion: 1, repositories: sorted }, null, 2)}\n`;
}

export function serializeFleetScannerConfig(config) {
  return `${JSON.stringify(
    {
      schemaVersion: FLEET_SCANNER_SCHEMA_VERSION,
      repoMapFile: config.repoMapFile,
      allowedRepos: [...config.allowedRepos].sort(),
      worktreeRoot: config.worktreeRoot,
      stateRoot: config.stateRoot,
      workspaceWriteEnabled: config.workspaceWriteEnabled === true,
      localCommitEnabled: config.localCommitEnabled === true,
      remotePublishEnabled: config.remotePublishEnabled === true,
    },
    null,
    2,
  )}\n`;
}

export function persistAuthorizationSync(sync, deps = {}) {
  const commit = deps.commitAtomicFileWrite ?? commitAtomicFileWrite;
  writeIfChanged(sync.config.repoMapFile, serializeRepoMap(sync.repoMap), 0o600, "fleet-repo-map", commit);
  if (deps.configPath) {
    writeIfChanged(deps.configPath, serializeFleetScannerConfig(sync.config), 0o600, "fleet-scanner", commit);
  }
}

function writeIfChanged(targetPath, contents, finalMode, tempPrefix, commit) {
  if (fs.existsSync(targetPath)) {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) throw new Error("Refusing to overwrite symlink authorization file");
    if (!stat.isFile()) throw new Error("Refusing to overwrite non-file authorization path");
    if ((stat.mode & 0o022) !== 0) throw new Error("Authorization file must not be group or world writable");
    if (fs.readFileSync(targetPath, "utf8") === contents) return "unchanged";
  }
  commit(targetPath, contents, finalMode, tempPrefix);
  return "written";
}
