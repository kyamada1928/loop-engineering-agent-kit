#!/usr/bin/env node
/**
 * Discord Human Decision delivery reconcile.
 * Delivers / redelivers exactly one actionable Discord card per pending canonical decision.
 * No-op unless the shared authority file makes Discord the Human Authority.
 *
 * Usage:
 *   node scripts/human-decision-transport/discord-delivery-cli.mjs reconcile --runtime-config <path> [--dry-run] [--decision <hd_id>]
 */
import { pathToFileURL } from "node:url";
import { readRuntimeConfig } from "../telegram-response/openclaw-inbound.mjs";
import { readHumanDecisionAuthority } from "./authority-config.mjs";
import { reconcileDiscordForStateRoot } from "./discord-delivery-runtime.mjs";

const USAGE = "Usage: discord-delivery-cli.mjs reconcile --runtime-config <path> [--dry-run] [--decision <hd_id>]";

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== "reconcile") throw new Error(USAGE);
  const out = { command, dryRun: false, runtimeConfigPath: null, decisionId: null };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--runtime-config") out.runtimeConfigPath = rest[++index] ?? null;
    else if (arg === "--decision") out.decisionId = rest[++index] ?? null;
    else throw new Error(USAGE);
  }
  if (!out.runtimeConfigPath) throw new Error(USAGE);
  return out;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const env = options.env ?? process.env;
  const args = parseArgs(argv);
  const authority = readHumanDecisionAuthority(args.runtimeConfigPath, options.readConfig ?? readRuntimeConfig);
  if (!authority.ok) throw new Error(`Human Decision authority config invalid: ${authority.reasonCode}`);
  const result = await reconcileDiscordForStateRoot({
    stateRoot: authority.runtimeConfig?.stateRoot,
    authority,
    env,
    registryPath: authority.runtimeConfig?.fleetRegistryPath,
    loadFleetRegistry: options.loadFleetRegistry,
    componentTtlMs: options.componentTtlMs,
    dryRun: args.dryRun,
    decisionId: args.decisionId,
    now: options.now,
    send: options.send,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
