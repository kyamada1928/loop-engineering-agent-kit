#!/usr/bin/env node
import path from "node:path";
import { checkLockAvailable } from "./codex-runner/lock.mjs";
import { loadRegistry } from "./fleet-registry/registry.mjs";
import { loadAndValidateFleetScannerConfig, applyFleetScannerConfigEnv } from "./fleet-scanner/config.mjs";
import { reconcileApprovedDispatch } from "./dispatch-consumer/consumer.mjs";

function usage() {
  return [
    "Usage: node scripts/reconcile-approved-dispatch.mjs --repo-key <key> --issue <number> --reason <reason> [--config <fleet-scanner.json>]",
    "",
    "Allowed reasons:",
    "  abandoned-poc",
    "  obsolete-approved-dispatch",
  ].join("\n");
}

function parseArgs(argv) {
  const parsed = { config: "/Users/example/.config/koki-agent-kit/fleet-scanner.json" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--repo-key" && next) {
      parsed.repoKey = next;
      index += 1;
    } else if (arg === "--issue" && next) {
      parsed.issue = Number(next);
      index += 1;
    } else if (arg === "--reason" && next) {
      parsed.reason = next;
      index += 1;
    } else if (arg === "--config" && next) {
      parsed.config = next;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return parsed;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }
  if (!args.repoKey || !Number.isInteger(args.issue) || args.issue < 1 || !args.reason) {
    console.error(usage());
    return 2;
  }
  if (!path.isAbsolute(args.config)) throw new Error("Fleet scanner config path must be absolute");
  const config = loadAndValidateFleetScannerConfig(args.config);
  const env = applyFleetScannerConfigEnv(process.env, config);
  const registry = await (deps.loadRegistry ?? loadRegistry)({ registryPath: deps.registryPath });
  const result = await (deps.reconcile ?? reconcileApprovedDispatch)({
    stateRoot: env.AGENT_KIT_STATE_ROOT,
    repoKey: args.repoKey,
    issueNumber: args.issue,
    reasonCode: args.reason,
    registry,
    env,
    execText: deps.execText,
    now: deps.now,
    hasActiveExecution: deps.hasActiveExecution ?? (() => !checkLockAvailable(env).available),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.result === "reconciled" || result.result === "already-reconciled" ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
