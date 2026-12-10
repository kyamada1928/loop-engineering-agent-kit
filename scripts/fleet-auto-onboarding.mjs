#!/usr/bin/env node
import { loadAndValidateFleetScannerConfig } from "./fleet-scanner/config.mjs";
import { runFleetAutoOnboardingCycle, persistAuthorizationSync } from "./fleet-auto-onboarding/auto.mjs";
import { createTrustedOnboardingChecks } from "./fleet-onboarding/checks.mjs";

function parseArgs(argv) {
  const options = { dryRun: false, configPath: null };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--dry-run") {
      if (options.dryRun) throw new Error("Duplicate option: --dry-run");
      options.dryRun = true;
      continue;
    }
    if (token === "--config") {
      if (options.configPath) throw new Error("Duplicate option: --config");
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --config");
      options.configPath = value;
      index += 1;
      continue;
    }
    throw new Error(`Unsupported option: ${token}`);
  }
  return options;
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const parsed = parseArgs(argv);
  const loadConfig = deps.loadAndValidateFleetScannerConfig ?? loadAndValidateFleetScannerConfig;
  const runCycle = deps.runFleetAutoOnboardingCycle ?? runFleetAutoOnboardingCycle;
  const createChecks = deps.createTrustedOnboardingChecks ?? createTrustedOnboardingChecks;
  const baseConfig = parsed.configPath ? loadConfig(parsed.configPath) : null;
  const result = await runCycle({
    env,
    dryRun: parsed.dryRun,
    syncAuthorization: Boolean(baseConfig),
    baseConfig,
    persistAuthorization: baseConfig
      ? (sync) => persistAuthorizationSync(sync, { configPath: parsed.configPath })
      : undefined,
    checks: createChecks({ env, dryRun: parsed.dryRun }),
  });
  process.stdout.write(
    `Fleet auto-onboarding discovered=${result.summary.discovered} eligible=${result.summary.eligible} new=${result.summary.newEligible} active=${result.summary.active} blocked=${result.summary.blockedTotal} disabled=${result.summary.disabled}\n`,
  );
  for (const entry of result.results) {
    process.stdout.write(`${entry.identity} action=${entry.action} state=${entry.state}${entry.reasonCode ? ` reasonCode=${entry.reasonCode}` : ""}\n`);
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

