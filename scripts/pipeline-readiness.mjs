#!/usr/bin/env node
import { parseReadinessArgs } from "./pipeline-readiness/cli.mjs";
import { evaluateReadiness, printReadinessResult } from "./pipeline-readiness/readiness.mjs";

export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    const parsed = parseReadinessArgs(argv);
    const result = await evaluateReadiness({
      repoKey: parsed.repoKey,
      requireIsolatedParity: parsed.requireIsolatedParity,
      env: deps.env ?? process.env,
    });
    printReadinessResult(result, deps.stdout);
    return result.result === "ready" ? 0 : 4;
  } catch (error) {
    (deps.stderr ?? ((line) => console.error(line)))(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
