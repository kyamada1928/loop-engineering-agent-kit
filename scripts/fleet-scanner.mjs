#!/usr/bin/env node
import { runFleetScan, FleetScannerError } from "./fleet-scanner/scanner.mjs";
import { applyFleetScannerConfigEnv, loadAndValidateFleetScannerConfig } from "./fleet-scanner/config.mjs";
import { persistAuthorizationSync } from "./fleet-auto-onboarding/auto.mjs";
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

function printSafeJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export async function main(deps = {}) {
  let parsed;
  try {
    parsed = parseArgs(deps.argv ?? process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  try {
    const baseConfig = parsed.configPath === null ? null : loadAndValidateFleetScannerConfig(parsed.configPath);
    const env = baseConfig === null ? (deps.env ?? process.env) : applyFleetScannerConfigEnv(deps.env ?? process.env, baseConfig);
    const result = await runFleetScan({
      dryRun: parsed.dryRun,
      env,
      enableAutoOnboarding: true,
      onboardingChecks: deps.onboardingChecks ?? createTrustedOnboardingChecks({ env, dryRun: parsed.dryRun }),
      syncAuthorization: Boolean(baseConfig),
      baseConfig,
      persistAuthorization:
        baseConfig && !parsed.dryRun
          ? (sync) => persistAuthorizationSync(sync, { configPath: parsed.configPath })
          : undefined,
      consumeDispatchRequests: true,
      now: deps.now,
      registryPath: deps.registryPath,
      execText: deps.execText,
      kitRoot: deps.kitRoot,
    });
    printSafeJson(result);
    return 0;
  } catch (error) {
    const reasonCode = error instanceof FleetScannerError ? error.reasonCode : "fleet-scanner-error";
    printSafeJson({
      schemaVersion: 1,
      dryRun: parsed.dryRun,
      candidateFound: false,
      selectedRepoKey: null,
      selectedRepository: null,
      selectedIssueNumber: null,
      dispatchInvoked: false,
      reasonCode,
    });
    console.error(error instanceof Error ? error.message : String(error));
    return 3;
  }
}

const invokedAsCli = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (invokedAsCli) {
  process.exitCode = await main();
}
