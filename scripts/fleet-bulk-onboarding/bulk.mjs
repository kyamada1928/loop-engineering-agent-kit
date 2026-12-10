import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  getRepository,
  registerDiscoveredRepository,
  transitionRepositoryState,
} from "../fleet-registry/registry.mjs";
import { buildOnboardingPlan, markBlocked } from "../fleet-onboarding/onboarding.mjs";

export const REQUIRED_AGENT_LABELS = [
  { name: "agent:ready", color: "1D76DB", description: "Human-approved queue entry for read-only agent analysis" },
  { name: "agent:running", color: "FBCA04", description: "Read-only agent analysis is currently running" },
  { name: "agent:analyzed", color: "0E8A16", description: "Read-only agent analysis completed successfully" },
  { name: "agent:blocked", color: "D93F0B", description: "Agent stopped safely and needs human review" },
  { name: "agent:failed", color: "B60205", description: "Agent failed due to a technical error" },
  { name: "agent:write-approved", color: "5319E7", description: "Human-only approval for agent workspace write" },
  { name: "agent:implementing", color: "FBCA04", description: "Agent workspace write or local implementation is in progress" },
  { name: "agent:pr-open", color: "0E8A16", description: "Agent implementation draft pull request is open" },
  { name: "agent:done", color: "5319E7", description: "Agent implementation PR merged; Issue remains open for audit" },
];

function repoKeyFromIdentity(identity) {
  return identity
    .split("/")[1]
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isDirty(repoPath) {
  return execFileSync("git", ["-C", repoPath, "status", "--short"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim().length > 0;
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

function markBlockedFromAnyState(registry, repoKey, reasonCode) {
  const current = getRepository(registry, repoKey);
  if (!current) throw new Error("Fleet repository not found");
  if (current.state === "BLOCKED") {
    const onboarding = transitionRepositoryState(registry, repoKey, "ONBOARDING", { reasonCode: null });
    return markBlocked(onboarding, repoKey, reasonCode);
  }
  if (current.state === "DISCOVERED") {
    const onboarding = transitionRepositoryState(registry, repoKey, "ONBOARDING", { reasonCode: null });
    return markBlocked(onboarding, repoKey, reasonCode);
  }
  return markBlocked(registry, repoKey, reasonCode);
}

function activateFromOnboarding(registry, repoKey, now) {
  return transitionRepositoryState(registry, repoKey, "ACTIVE", { now, reasonCode: null });
}

export function shouldCreateOnboardingPr({ missingConfig, existingOpenPr, dirty }) {
  return Boolean(missingConfig && !existingOpenPr && !dirty);
}

export async function bulkOnboardExistingRepositories({ registry, discovery, fleetRoot, checks = {}, now = new Date().toISOString() }) {
  let nextRegistry = registry;
  const results = [];
  const eligible = (discovery.repositories || []).filter((repo) => repo.classification === "ELIGIBLE");

  for (const discovered of eligible) {
    const identity = discovered.githubOwnerRepo;
    const repoKey = discovered.repoKey || repoKeyFromIdentity(identity);
    const localPath = discovered.localPath || path.join(fleetRoot, discovered.relativePath);
    let repository = getRepository(nextRegistry, repoKey) || getRepository(nextRegistry, identity);

    try {
      if (!repository) {
        nextRegistry = registerDiscoveredRepository(nextRegistry, {
          repoKey,
          githubOwnerRepo: identity,
          localPath,
          defaultBranch: discovered.defaultBranch ?? null,
          discoveredAt: now,
        });
        repository = getRepository(nextRegistry, repoKey);
      }

      if (repository.state === "ACTIVE") {
        results.push({ repoKey, identity, state: "ACTIVE", reasonCode: null, blockers: [], labelsCreated: [] });
        continue;
      }
      if (repository.state === "DISABLED") {
        results.push({ repoKey, identity, state: "DISABLED", reasonCode: "DISABLED", blockers: ["DISABLED"], labelsCreated: [] });
        continue;
      }

      const dirty = isDirty(repository.local.path);
      const labelsCreated = ensureLabels(checks, repository);
      if (dirty) {
        nextRegistry = markBlockedFromAnyState(nextRegistry, repoKey, "DIRTY_CANONICAL_CHECKOUT");
        results.push({
          repoKey,
          identity,
          state: "BLOCKED",
          reasonCode: "DIRTY_CANONICAL_CHECKOUT",
          blockers: ["DIRTY_CANONICAL_CHECKOUT"],
          labelsCreated,
        });
        continue;
      }

      if (repository.state === "DISCOVERED" || repository.state === "BLOCKED") {
        nextRegistry = transitionRepositoryState(nextRegistry, repoKey, "ONBOARDING", { now, reasonCode: null });
        repository = getRepository(nextRegistry, repoKey);
      }

      const plan = await buildOnboardingPlan(repository, checks);
      if (plan.decision === "ACTIVE") {
        nextRegistry = activateFromOnboarding(nextRegistry, repoKey, now);
        results.push({ repoKey, identity, state: "ACTIVE", reasonCode: null, blockers: [], labelsCreated });
      } else {
        nextRegistry = markBlockedFromAnyState(nextRegistry, repoKey, plan.reasonCode || "UNKNOWN");
        results.push({
          repoKey,
          identity,
          state: "BLOCKED",
          reasonCode: plan.reasonCode || "UNKNOWN",
          blockers: plan.blockers.map((blocker) => blocker.reasonCode),
          labelsCreated,
        });
      }
    } catch (error) {
      results.push({
        repoKey,
        identity,
        state: "BLOCKED",
        reasonCode: "UNKNOWN",
        blockers: ["UNKNOWN"],
        labelsCreated: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const repositories = nextRegistry.repositories;
  return {
    registry: nextRegistry,
    results,
    summary: {
      discovered: discovery.repositories?.length || 0,
      eligible: eligible.length,
      active: repositories.filter((repo) => repo.state === "ACTIVE").length,
      blocked: repositories.filter((repo) => repo.state === "BLOCKED").length,
      disabled: repositories.filter((repo) => repo.state === "DISABLED").length,
    },
  };
}
