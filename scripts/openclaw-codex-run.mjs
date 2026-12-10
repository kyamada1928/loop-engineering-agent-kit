#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bridgeLog,
  buildRunnerInvocation,
  EX_UNAVAILABLE,
  EX_USAGE,
  extractRunnerSummary,
  parseBridgeArgs,
  toBridgeExitCode,
} from "./openclaw/bridge.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fail(message, code = EX_USAGE) {
  console.error(message);
  process.exitCode = code;
}

function main() {
  let parsed;
  try {
    parsed = parseBridgeArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return;
  }

  try {
    const invocation = buildRunnerInvocation(parsed, process.env, root);
    if (process.env.AGENT_KIT_OPENCLAW_BRIDGE_TEST_MODE === "1") {
      console.log(JSON.stringify({ command: invocation.command, args: invocation.args, shell: invocation.shell }));
      return;
    }
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: root,
      encoding: "utf8",
      // Capture so M-10d can parse a safe summary, while still forwarding for M-9b visibility.
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    const exitCode = toBridgeExitCode(result);
    const summary = extractRunnerSummary(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    console.error(
      JSON.stringify(
        bridgeLog({
          ...parsed,
          runnerExitCode: summary?.runnerExitCode ?? exitCode,
          result:
            summary?.result === "failed-before-codex"
              ? "runner-exited-nonzero"
              : exitCode === 0
                ? "runner-exited-zero"
                : "runner-exited-nonzero",
          cleanupResult: summary?.cleanupResult ?? null,
          worktreePreserved: summary?.worktreePreserved === true,
          reasonCode: summary?.reasonCode ?? null,
        }),
      ),
    );
    process.exitCode = exitCode;
  } catch (error) {
    console.error(
      JSON.stringify(
        bridgeLog({
          ...parsed,
          runnerExitCode: null,
          result: "failed-before-runner",
          cleanupResult: null,
          worktreePreserved: false,
          reasonCode: "bridge-spawn-failed",
        }),
      ),
    );
    fail(error instanceof Error ? error.message : String(error), EX_UNAVAILABLE);
  }
}

main();
