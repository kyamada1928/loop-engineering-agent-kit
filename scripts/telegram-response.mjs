#!/usr/bin/env node
import { parseTelegramResponseArgs } from "./telegram-response/cli.mjs";
import { runTelegramResponse } from "./telegram-response/run.mjs";

async function main() {
  try {
    const options = parseTelegramResponseArgs(process.argv.slice(2));
    const result = await runTelegramResponse(options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.result === "rejected" || result.result === "failed" ? 5 : 0;
  } catch {
    process.stdout.write(
      `${JSON.stringify({
        schemaVersion: 1,
        timestamp: new Date().toISOString(),
        interactionId: null,
        repoKey: null,
        issueNumber: null,
        result: "rejected",
        reasonCode: "invalid-cli",
        responseAccepted: false,
        githubWriteAttempted: false,
        githubCommentCreated: false,
        deduplicated: false,
        interactionState: null,
      })}\n`,
    );
    process.exitCode = 2;
  }
}

await main();
