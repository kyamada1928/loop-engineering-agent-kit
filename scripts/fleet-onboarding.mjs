#!/usr/bin/env node
import { getRepository, loadRegistry } from "./fleet-registry/registry.mjs";
import { buildOnboardingPlan } from "./fleet-onboarding/onboarding.mjs";

function parseArgs(argv) {
  if (argv.length !== 2 || argv[0] !== "inspect") {
    throw new Error("Usage: node scripts/fleet-onboarding.mjs inspect <repo-key>");
  }
  if (!/^[a-z0-9-]+$/.test(argv[1])) throw new Error("Invalid repoKey");
  return { repoKey: argv[1] };
}

function safe(value) {
  return String(value ?? "").replace(/[\u0000-\u001F\u007F]/g, "?");
}

export async function main(argv = process.argv.slice(2)) {
  const { repoKey } = parseArgs(argv);
  const registry = await loadRegistry();
  const repository = getRepository(registry, repoKey);
  if (!repository) throw new Error("Fleet repository not found");
  const plan = await buildOnboardingPlan(repository);
  process.stdout.write(`Fleet onboarding inspection repoKey=${safe(plan.repoKey)} decision=${safe(plan.decision)}\n`);
  if (plan.reasonCode) process.stdout.write(`reasonCode=${safe(plan.reasonCode)}\n`);
  for (const action of plan.actionsRequired) process.stdout.write(`actionRequired=${safe(action)}\n`);
  return plan;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
