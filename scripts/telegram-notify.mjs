#!/usr/bin/env node
import { parseTelegramNotifyArgs } from "./telegram-notify/cli.mjs";
import { runTelegramNotify } from "./telegram-notify/run.mjs";

export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    const parsed = parseTelegramNotifyArgs(argv);
    const result = await runTelegramNotify({ ...parsed, env: deps.env ?? process.env, execText: deps.execText, send: deps.send, now: deps.now, kitRoot: deps.kitRoot });
    (deps.stdout ?? ((line) => process.stdout.write(`${line}\n`)))(JSON.stringify(result));
    return 0;
  } catch (error) {
    (deps.stderr ?? ((line) => console.error(line)))(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
