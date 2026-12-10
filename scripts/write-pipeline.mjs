#!/usr/bin/env node
import { parseWritePipelineArgs } from "./write-pipeline/cli.mjs";
import { runWritePipeline } from "./write-pipeline/run.mjs";

export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    const parsed = parseWritePipelineArgs(argv);
    const result = await runWritePipeline({ repoKey: parsed.repoKey, issueNumber: parsed.issueNumber, env: deps.env ?? process.env });
    (deps.stdout ?? ((line) => process.stdout.write(`${line}\n`)))(JSON.stringify(result));
    return result.result === "pr-open" ? 0 : 4;
  } catch (error) {
    (deps.stderr ?? ((line) => console.error(line)))(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
