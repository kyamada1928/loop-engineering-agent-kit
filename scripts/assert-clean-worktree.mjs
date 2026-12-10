#!/usr/bin/env node
/**
 * Fail if the caller repository working tree is dirty.
 *
 * Usage:
 *   node scripts/assert-clean-worktree.mjs --repo <path>
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

function parseArgs(argv) {
  let repo = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo") {
      repo = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node assert-clean-worktree.mjs --repo <path>");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return { repo: path.resolve(repo) };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  const result = spawnSync(
    "git",
    ["-C", options.repo, "status", "--porcelain"],
    {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    },
  );

  if (result.error) {
    console.error(`git status failed: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }

  if (result.status !== 0) {
    console.error(
      `git status exited ${result.status}\n${result.stderr || result.stdout}`,
    );
    process.exitCode = 1;
    return;
  }

  const porcelain = (result.stdout || "").trim();
  if (porcelain !== "") {
    console.error(
      "Caller repository working tree changed during doctor workflow:\n" +
        porcelain,
    );
    process.exitCode = 1;
    return;
  }

  console.log(`Working tree clean: ${options.repo}`);
  process.exitCode = 0;
}

main();
