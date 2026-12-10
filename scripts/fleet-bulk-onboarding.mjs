#!/usr/bin/env node
import { resolveFleetRoot } from "./fleet-discovery/config.mjs";
import { discoverFleet } from "./fleet-discovery/discovery.mjs";
import { loadRegistry, persistRegistry } from "./fleet-registry/registry.mjs";
import { bulkOnboardExistingRepositories } from "./fleet-bulk-onboarding/bulk.mjs";
import { createTrustedOnboardingChecks } from "./fleet-onboarding/checks.mjs";

function parseArgs(argv) {
  if (argv.length > 1) throw new Error("Usage: node scripts/fleet-bulk-onboarding.mjs [--dry-run]");
  if (argv.length === 0) return { dryRun: false };
  if (argv[0] !== "--dry-run") throw new Error(`Unsupported option: ${argv[0]}`);
  return { dryRun: true };
}

export async function main(argv = process.argv.slice(2)) {
  const { dryRun } = parseArgs(argv);
  const fleetRoot = resolveFleetRoot();
  const discovery = discoverFleet({ fleetRoot });
  const registry = await loadRegistry();
  const result = await bulkOnboardExistingRepositories({
    registry,
    discovery,
    fleetRoot,
    checks: createTrustedOnboardingChecks({ dryRun }),
  });
  if (!dryRun) await persistRegistry(result.registry);

  process.stdout.write(
    `Fleet bulk onboarding discovered=${result.summary.discovered} eligible=${result.summary.eligible} active=${result.summary.active} blocked=${result.summary.blocked} disabled=${result.summary.disabled}\n`,
  );
  for (const repo of result.results) {
    process.stdout.write(`${repo.identity} state=${repo.state}${repo.reasonCode ? ` reasonCode=${repo.reasonCode}` : ""}\n`);
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
