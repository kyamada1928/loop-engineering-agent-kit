#!/usr/bin/env node
import { resolveFleetRoot } from "./fleet-discovery/config.mjs";
import { discoverFleet } from "./fleet-discovery/discovery.mjs";
import { formatFleetSummary } from "./fleet-discovery/output.mjs";

function parseArgs(argv) {
  if (argv.length > 0) throw new Error("fleet-discover does not accept CLI arguments");
  return {};
}

export function main(argv = process.argv.slice(2), env = process.env) {
  parseArgs(argv);
  const fleetRoot = resolveFleetRoot(env);
  const result = discoverFleet({ fleetRoot });
  process.stdout.write(formatFleetSummary(result));
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
